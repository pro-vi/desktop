import crypto from 'node:crypto';
import { locationFromConversationUrl, parseEntryTarget } from '../../provider-location.mjs';
import { SUPPORTED_PROVIDER_IDS } from '../../providers/descriptors.mjs';
import { assertNoForbiddenSecrets } from '../../privacy-projection.mjs';
import {
  LIBRARY_LOCAL_ID_PATTERN,
  formatConversationIdentity,
  identityFromOwnedLocation,
  parseProfileScopeId
} from '../../conversation-identity.mjs';
import {
  parseImportCounts,
  parseImportCursor,
  parseIsoDateTime
} from '../../conversation-catalog-contract.mjs';
import { parseExportGrantId } from '../../export-import-grants.mjs';
import { normalizeVendorToken, requestSourceForBody } from '../request-fields.mjs';
import { advisoryTabIdForRequest, getTabMeta, resolveTab, runExclusive } from '../tab-targets.mjs';
import { catalogHttpError, parseBody, sendJson, transcriptHttpError } from '../router.mjs';

const TRANSCRIPT_REQUEST_KEYS = Object.freeze({
  track: Object.freeze(['label', 'tags', 'key', 'profileScopeId']),
  sync: Object.freeze(['sourceId']),
  get: Object.freeze(['identity', 'snapshot', 'cursor', 'limit', 'includePaths']),
  query: Object.freeze([
    'identity',
    'chatUrl',
    'profileScopeId',
    'key',
    'tabId',
    'snapshot',
    'turnId',
    'includeReply',
    'anchorTurnId',
    'relation',
    'beforeCount',
    'afterCount',
    'includeAnchor',
    'direction',
    'tail',
    'order',
    'roles',
    'cursor',
    'limit',
    'previewChars',
    'includeFiles',
    'maxResponseBytes',
    'refresh',
    'pendingWaitMs'
  ]),
  forget: Object.freeze(['sourceId', 'confirm'])
});

const CATALOG_REQUEST_KEYS = Object.freeze({
  grant: Object.freeze(['profileScopeId']),
  import: Object.freeze(['grantId', 'profileScopeId']),
  verify: Object.freeze(['identity', 'key']),
  reassign: Object.freeze(['importId', 'newProfileScopeId', 'confirm'])
});
const MAX_CATALOG_IMPORT_SUMMARIES = 100;

function isExactRecord(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

async function sendTranscriptResponse(res, operation) {
  try {
    return sendJson(res, 200, await operation());
  } catch (error) {
    const mapped = transcriptHttpError(error);
    return sendJson(res, mapped.code, mapped.body);
  }
}

async function sendCatalogResponse(res, operation) {
  try {
    return sendJson(res, 200, await operation());
  } catch (error) {
    const mapped = catalogHttpError(error);
    return sendJson(res, mapped.code, mapped.body);
  }
}

function catalogRequestError(code = 'catalog_request_invalid') {
  const error = new Error(code);
  error.code = code;
  return error;
}

function transcriptRequestError(code = 'transcript_request_invalid') {
  const error = new Error(code);
  error.code = code;
  return error;
}

function safeExportGrantOutcome(value, expectedProfileScopeId) {
  if (value?.status === 'cancelled') return { status: 'cancelled' };
  try {
    if (value?.status !== 'granted' || !value.grant || typeof value.grant !== 'object') {
      throw new Error('invalid_grant_outcome');
    }
    const profileScopeId = parseProfileScopeId(value.grant.profileScopeId);
    if (profileScopeId !== expectedProfileScopeId) throw new Error('grant_scope_mismatch');
    return {
      status: 'granted',
      grant: {
        grantId: parseExportGrantId(value.grant.grantId),
        profileScopeId,
        expiresAt: parseIsoDateTime(value.grant.expiresAt, 'grant.expiresAt')
      }
    };
  } catch {
    throw catalogRequestError('catalog_service_unavailable');
  }
}

function safeCatalogImportSummary(value) {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_import');
    if (typeof value.id !== 'string' || !LIBRARY_LOCAL_ID_PATTERN.test(value.id)) throw new Error('invalid_import_id');
    if (!['open', 'complete', 'partial'].includes(value.status)) throw new Error('invalid_import_status');
    if (value.readOnlyReason !== null && value.readOnlyReason !== 'legacy-record-limit') {
      throw new Error('invalid_read_only_reason');
    }
    const profileScopeId = parseProfileScopeId(value.assignment?.profileScopeId);
    if (value.assignment?.confirmed !== true) throw new Error('unconfirmed_scope');
    let suspension = null;
    if (value.suspension !== null) {
      if (!value.suspension || !['interrupted', 'scope-reassigned'].includes(value.suspension.reason)) {
        throw new Error('invalid_suspension');
      }
      suspension = {
        reason: value.suspension.reason,
        observedAt: parseIsoDateTime(value.suspension.observedAt, 'suspension.observedAt')
      };
    }
    return {
      schemaVersion: 1,
      importId: value.id,
      profileScopeId,
      status: value.status,
      readOnlyReason: value.readOnlyReason,
      cursor: parseImportCursor(value.cursor),
      counts: parseImportCounts(value.counts),
      suspension,
      createdAt: parseIsoDateTime(value.createdAt, 'createdAt'),
      updatedAt: parseIsoDateTime(value.updatedAt, 'updatedAt')
    };
  } catch {
    throw catalogRequestError('catalog_service_unavailable');
  }
}

export function createTranscriptRoutes({
  tabs, defaultTabId, vendors, transcriptSync, transcriptRead, transcriptQuery = null, localArtifactIndex = null, catalogSync, requestExportGrant,
  scopesForListedTab, distinctScopes, reserveOperationScopes, releaseOperationScopes, assertTabNotBusy
}) {
  return {
    'POST /catalog/export-grant': async ({ req, res, url }) => {
      return await sendCatalogResponse(res, async () => {
        if (url.search) throw catalogRequestError();
        const body = await parseBody(req);
        if (!isExactRecord(body, CATALOG_REQUEST_KEYS.grant) || typeof body.profileScopeId !== 'string') {
          throw catalogRequestError();
        }
        if (typeof requestExportGrant !== 'function') throw catalogRequestError('catalog_service_unavailable');
        const profileScopeId = parseProfileScopeId(body.profileScopeId);
        return safeExportGrantOutcome(await requestExportGrant({ profileScopeId }), profileScopeId);
      });
    },

    'POST /catalog/import': async ({ req, res, url }) => {
      return await sendCatalogResponse(res, async () => {
        if (url.search) throw catalogRequestError();
        const body = await parseBody(req);
        if (
          !isExactRecord(body, CATALOG_REQUEST_KEYS.import) ||
          typeof body.grantId !== 'string' || typeof body.profileScopeId !== 'string'
        ) {
          throw catalogRequestError();
        }
        if (!catalogSync || typeof catalogSync.importExport !== 'function') {
          throw catalogRequestError('catalog_service_unavailable');
        }
        return await catalogSync.importExport(body);
      });
    },

    'POST /catalog/verify': async ({ req, res, url }) => {
      return await sendCatalogResponse(res, async () => {
        if (url.search) throw catalogRequestError();
        const body = await parseBody(req);
        if (
          !isExactRecord(body, CATALOG_REQUEST_KEYS.verify) ||
          !body.identity || typeof body.key !== 'string'
        ) {
          throw catalogRequestError();
        }
        if (!catalogSync || typeof catalogSync.verifyByNavigation !== 'function') {
          throw catalogRequestError('catalog_service_unavailable');
        }
        return await catalogSync.verifyByNavigation(body.identity, body.key);
      });
    },

    'POST /catalog/reassign': async ({ req, res, url }) => {
      return await sendCatalogResponse(res, async () => {
        if (url.search) throw catalogRequestError();
        const body = await parseBody(req);
        if (
          !isExactRecord(body, CATALOG_REQUEST_KEYS.reassign) ||
          typeof body.importId !== 'string' || typeof body.newProfileScopeId !== 'string' ||
          typeof body.confirm !== 'boolean'
        ) {
          throw catalogRequestError();
        }
        if (!catalogSync || typeof catalogSync.reassignImportScope !== 'function') {
          throw catalogRequestError('catalog_service_unavailable');
        }
        return await catalogSync.reassignImportScope(body);
      });
    },

    'GET /catalog/imports': async ({ res, url }) => {
      return await sendCatalogResponse(res, async () => {
        if (url.search) throw catalogRequestError();
        if (!catalogSync || typeof catalogSync.listImports !== 'function') {
          throw catalogRequestError('catalog_service_unavailable');
        }
        const imports = await catalogSync.listImports();
        if (!Array.isArray(imports)) throw catalogRequestError('catalog_service_unavailable');
        const summaries = imports
          .map(safeCatalogImportSummary)
          .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
        return {
          items: summaries.slice(0, MAX_CATALOG_IMPORT_SUMMARIES),
          truncated: summaries.length > MAX_CATALOG_IMPORT_SUMMARIES
        };
      });
    },

    'GET /catalog/list': async ({ res, url }) => {
      return await sendCatalogResponse(res, async () => {
        if (!catalogSync || typeof catalogSync.list !== 'function') {
          throw catalogRequestError('catalog_service_unavailable');
        }
        const allowed = new Set(['profileScopeId', 'cursor', 'limit']);
        for (const key of url.searchParams.keys()) {
          if (!allowed.has(key) || url.searchParams.getAll(key).length !== 1) throw catalogRequestError();
        }
        const request = {};
        if (url.searchParams.has('profileScopeId')) request.profileScopeId = url.searchParams.get('profileScopeId');
        if (url.searchParams.has('cursor')) request.cursor = url.searchParams.get('cursor');
        if (url.searchParams.has('limit')) {
          const rawLimit = url.searchParams.get('limit');
          if (!/^[1-9]\d{0,2}$/.test(rawLimit || '')) throw catalogRequestError();
          request.limit = Number(rawLimit);
        }
        return await catalogSync.list(request);
      });
    },

    'POST /transcripts/track': async ({ req, res, url, governor }) => {
      return await sendTranscriptResponse(res, async () => {
        if (url.search) throw transcriptRequestError();
        const body = await parseBody(req);
        if (
          !isExactRecord(body, TRANSCRIPT_REQUEST_KEYS.track) ||
          typeof body.label !== 'string' ||
          typeof body.key !== 'string' ||
          typeof body.profileScopeId !== 'string' ||
          !Array.isArray(body.tags) ||
          !body.key.trim()
        ) {
          throw transcriptRequestError();
        }
        if (!transcriptSync || typeof transcriptSync.track !== 'function') throw transcriptRequestError('transcript_service_unavailable');
        const scope = `key:${body.key}`;
        const advisoryTabId = advisoryTabIdForRequest({
          tabs,
          defaultTabId,
          body: { key: body.key },
          url,
          vendors
        });
        const initialScopes = distinctScopes(scope, scopesForListedTab(advisoryTabId));
        const op = {
          id: crypto.randomUUID(),
          kind: 'transcript-track',
          tabId: null,
          key: body.key,
          startedAt: Date.now(),
          source: requestSourceForBody(body),
          phase: 'resolving_tab',
          scope
        };
        const heldScopes = new Set();
        reserveOperationScopes({ heldScopes, scopes: initialScopes, operation: op });
        try {
          const tabId = await resolveTab({
            tabs,
            defaultTabId,
            body: { key: body.key },
            url,
            showTabsByDefault: governor.showTabsByDefault,
            createIfMissing: false,
            vendors
          });
          assertTabNotBusy(tabId);
          reserveOperationScopes({ heldScopes, scopes: scopesForListedTab(tabId), operation: op, tabId });
          const controller = tabs.getControllerById(tabId);
          const tabMeta = getTabMeta(tabs, tabId);
          const tabVendor = normalizeVendorToken(tabMeta?.vendorId);
          if (!SUPPORTED_PROVIDER_IDS.includes(tabVendor)) {
            throw transcriptRequestError('owned_conversation_required');
          }
          if (
            !controller ||
            typeof controller.runExclusive !== 'function' ||
            typeof controller.getUrl !== 'function'
          ) {
            throw transcriptRequestError('transcript_controller_unavailable');
          }
          const currentUrl = await runExclusive(controller, async () => await controller.getUrl());
          let target;
          try {
            target = parseEntryTarget(currentUrl, { provider: tabVendor });
          } catch {
            throw transcriptRequestError('owned_conversation_required');
          }
          if (target?.kind !== 'canonical-conversation') {
            throw transcriptRequestError('owned_conversation_required');
          }
          const location = locationFromConversationUrl(target.chatUrl, { provider: tabVendor });
          const identity = identityFromOwnedLocation(body.profileScopeId, location);
          return await transcriptSync.track({
            label: body.label,
            tags: body.tags,
            key: body.key,
            identity,
            location
          });
        } finally {
          releaseOperationScopes(heldScopes, op.id);
        }
      });
    },

    'POST /transcripts/sync': async ({ req, res, url }) => {
      return await sendTranscriptResponse(res, async () => {
        if (url.search) throw transcriptRequestError();
        const body = await parseBody(req);
        if (
          !isExactRecord(body, TRANSCRIPT_REQUEST_KEYS.sync) ||
          typeof body.sourceId !== 'string' ||
          !LIBRARY_LOCAL_ID_PATTERN.test(body.sourceId)
        ) {
          throw transcriptRequestError();
        }
        if (!transcriptSync || typeof transcriptSync.sync !== 'function') throw transcriptRequestError('transcript_service_unavailable');
        return await transcriptSync.sync(body.sourceId, 'manual');
      });
    },

    'GET /transcripts/list': async ({ res, url }) => {
      return await sendTranscriptResponse(res, async () => {
        if (url.search) throw transcriptRequestError();
        if (!transcriptSync || typeof transcriptSync.list !== 'function') throw transcriptRequestError('transcript_service_unavailable');
        return await transcriptSync.list();
      });
    },

    'POST /transcripts/get': async ({ req, res, url }) => {
      return await sendTranscriptResponse(res, async () => {
        if (url.search) throw transcriptRequestError();
        const body = await parseBody(req);
        if (
          !body ||
          typeof body !== 'object' ||
          Array.isArray(body) ||
          !Object.hasOwn(body, 'identity') ||
          Object.keys(body).some((key) => !TRANSCRIPT_REQUEST_KEYS.get.includes(key))
        ) {
          throw transcriptRequestError();
        }
        if (!transcriptRead || typeof transcriptRead.get !== 'function') {
          throw transcriptRequestError('transcript_service_unavailable');
        }
        return await transcriptRead.get(body);
      });
    },

    'POST /transcripts/query': async ({ req, res, url }) => {
      return await sendTranscriptResponse(res, async () => {
        if (url.search) throw transcriptRequestError();
        const body = await parseBody(req);
        if (
          !body ||
          typeof body !== 'object' ||
          Array.isArray(body) ||
          (!Object.hasOwn(body, 'identity') && !Object.hasOwn(body, 'chatUrl')) ||
          Object.keys(body).some((key) => !TRANSCRIPT_REQUEST_KEYS.query.includes(key))
        ) {
          throw transcriptRequestError();
        }
        if (!transcriptQuery || typeof transcriptQuery.query !== 'function') {
          throw transcriptRequestError('transcript_service_unavailable');
        }
        const out = await transcriptQuery.query(body);
        assertNoForbiddenSecrets(out, { field: 'http.transcripts.query' });
        return out;
      });
    },

    'POST /transcripts/forget': async ({ req, res, url }) => {
      return await sendTranscriptResponse(res, async () => {
        if (url.search) throw transcriptRequestError();
        const body = await parseBody(req);
        if (
          !isExactRecord(body, TRANSCRIPT_REQUEST_KEYS.forget) ||
          typeof body.sourceId !== 'string' ||
          !LIBRARY_LOCAL_ID_PATTERN.test(body.sourceId)
        ) {
          throw transcriptRequestError();
        }
        if (body.confirm !== true) throw transcriptRequestError('transcript_confirmation_required');
        if (!transcriptSync || typeof transcriptSync.forget !== 'function') throw transcriptRequestError('transcript_service_unavailable');
        const existingSource = typeof transcriptSync.list === 'function'
          ? (await transcriptSync.list().catch(() => [])).find((item) => item?.id === body.sourceId) || null
          : null;
        const outcome = await transcriptSync.forget(body.sourceId);
        // Fallback cleanup for lightweight test stubs that bypass createTranscriptSyncService's forget hooks.
        if (outcome?.revokedLifetimeId) {
          if (typeof transcriptQuery?.onSourceForgotten === 'function') {
            const identityKey = existingSource?.identity
              ? formatConversationIdentity(existingSource.identity)
              : null;
            transcriptQuery.onSourceForgotten(outcome.revokedLifetimeId, identityKey);
          }
          if (existingSource?.identity && typeof localArtifactIndex?.removeByIdentity === 'function') {
            await localArtifactIndex.removeByIdentity(existingSource.identity).catch(() => {});
          }
        }
        if (outcome && typeof outcome === 'object') {
          const { revokedLifetimeId: _revoked, ...publicOutcome } = outcome;
          return publicOutcome;
        }
        return outcome;
      });
    }
  };
}
