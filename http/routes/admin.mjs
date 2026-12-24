import crypto from 'node:crypto';
import { writeToken } from '../../state.mjs';
import { parseChatGptCompatibilityStatus } from '../../chatgpt-compatibility.mjs';
import { hasScopedTabSelector } from '../request-fields.mjs';
import { resolveTab } from '../tab-targets.mjs';
import { parseBody, sendJson } from '../router.mjs';

export function createAdminRoutes({
  appRevision, stateDir, tabs, defaultTabId, vendors, tokenRef, onHide, onShutdown, getStatus, getCompatibilityStatus,
  runStore, toolUsage, runsReady, activeQueries, runtimeSnapshot, pendingToolUsageWrites
}) {
  return {
    'GET /usage': async ({ res }) => {
      // Await the load so a fresh server merges the persisted map before
      // reporting; counts themselves read from memory, so a pending
      // write never hides a call.
      await pendingToolUsageWrites().catch(() => {});
      await runsReady.catch(() => {});
      return sendJson(res, 200, {
        ok: true,
        version: toolUsage.version,
        counts: toolUsage.counts,
        waitRequestKinds: toolUsage.waitRequestKinds,
        // Read from the run records at request time: failed runs whose
        // failure is explained, unregistered, or not recorded.
        runFailures: runStore.countFailures()
      });
    },

    'GET /status': async ({ res, url, governor }) => {
      const statusBody = {
        tabId: url.searchParams.get('tabId') || '',
        key: url.searchParams.get('key') || '',
        vendorId: url.searchParams.get('vendorId') || '',
        model: url.searchParams.get('model') || ''
      };
      const tabId = hasScopedTabSelector(statusBody, url)
        ? await resolveTab({ tabs, defaultTabId, body: statusBody, url, showTabsByDefault: governor.showTabsByDefault, createIfMissing: false, vendors })
        : defaultTabId;
      const st = await getStatus({ tabId });
      let compatibility;
      try {
        compatibility = parseChatGptCompatibilityStatus(await getCompatibilityStatus());
      } catch {
        compatibility = parseChatGptCompatibilityStatus(null);
      }
      return sendJson(res, 200, {
        ...st,
        maxTabs: tabs.maxTabs ?? null,
        compatibility,
        appRevision,
        activeQuery: activeQueries.get(tabId) || null,
        runtime: runtimeSnapshot()
      });
    },

    'POST /shutdown': async ({ req, res }) => {
      // Must be authenticated. Best-effort: return OK then let caller quit the app.
      const body = await parseBody(req);
      const scope = String(body.scope || 'app');
      if (scope !== 'app') return sendJson(res, 400, { error: 'invalid_scope' });
      sendJson(res, 200, { ok: true });
      await onHide?.({ tabId: defaultTabId }).catch(() => {});
      await onShutdown?.().catch(() => {});
      return;
    },

    'POST /rotate-token': async ({ res }) => {
      if (!stateDir) return sendJson(res, 500, { error: 'misconfigured_stateDir' });
      const next = crypto.randomBytes(24).toString('hex');
      await writeToken(next, stateDir);
      tokenRef.current = next;
      return sendJson(res, 200, { ok: true });
    }
  };
}
