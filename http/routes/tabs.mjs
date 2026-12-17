import { parseDotCursor, parseDotMessageBatch, parseDotOperationRequest } from '../../chatgpt-recipient.mjs';
import { resolveChatGptChatProfile } from '../../chatgpt-mode-intent.mjs';
import { assertNoModelIntent, normalizeVendorToken, positiveIntOr, trimOrNull } from '../request-fields.mjs';
import {
  chatGptPersistedMetaPatch,
  chatGptTabMetaPatch,
  defaultVendor,
  envShowTabsDefault,
  resolveTab,
  resolveVendor
} from '../tab-targets.mjs';
import { parseBody, sendJson } from '../router.mjs';

export function createTabRoutes({
  tabs, defaultTabId, vendors, onShow, onHide, getSettings, projectsReady, persistKeyMeta,
  getPersistedKeyMeta, assertChatTarget, runsReady, talkDotAction, readDotAction
}) {
  return {
    'POST /show': async ({ req, res, url, governor }) => {
      const body = await parseBody(req);
      const tabId = await resolveTab({ tabs, defaultTabId, body, url, showTabsByDefault: governor.showTabsByDefault, createIfMissing: true, vendors });
      await onShow?.({ tabId });
      return sendJson(res, 200, { ok: true });
    },

    'POST /hide': async ({ req, res, url, governor }) => {
      const body = await parseBody(req);
      const tabId = await resolveTab({ tabs, defaultTabId, body, url, showTabsByDefault: governor.showTabsByDefault, createIfMissing: false, vendors });
      await onHide?.({ tabId });
      return sendJson(res, 200, { ok: true });
    },

    'GET /tabs': async ({ res }) => {
      return sendJson(res, 200, { ok: true, tabs: tabs.listTabs(), defaultTabId });
    },

    'POST /tabs/create': async ({ req, res, url, governor }) => {
      await projectsReady;
      const body = await parseBody(req);
      await assertChatTarget(body, url);
      assertNoModelIntent(body);
      const key = (body.key ? String(body.key).trim() : '') || null;
      const name = (body.name ? String(body.name).trim() : '') || null;
      const show = typeof body.show === 'boolean' ? body.show : envShowTabsDefault() || governor.showTabsByDefault;
      const vendor = resolveVendor({ body, vendors }) || defaultVendor(vendors);
      const settings = await getSettings?.() || {};
      const savedMeta = getPersistedKeyMeta(key);
      const isChatGpt = normalizeVendorToken(vendor?.id || '') === 'chatgpt';
      const chatProfile = isChatGpt
        ? resolveChatGptChatProfile({
          key,
          projectUrl: trimOrNull(body.projectUrl),
          modeIntent: trimOrNull(body.modeIntent),
          settings,
          savedMeta
        })
        : null;
      const projectUrl = chatProfile
        ? chatProfile.projectUrl
        : trimOrNull(body.projectUrl) || savedMeta?.projectUrl || settings.defaultProjectUrl || null;
      const modeIntent = chatProfile?.modeIntent || null;
      const tabId = key
        ? await tabs.ensureTab({
          key,
          name,
          show,
          url: vendor?.url,
          vendorId: vendor?.id,
          vendorName: vendor?.name,
          projectUrl,
          modeIntent
        })
        : await tabs.createTab({ name, show, url: vendor?.url, vendorId: vendor?.id, vendorName: vendor?.name, projectUrl, modeIntent });
      const tabPatch = chatGptTabMetaPatch({ projectUrl, modeIntent });
      if (Object.keys(tabPatch).length) {
        tabs.updateTabMeta?.(tabId, tabPatch);
      }
      if (key && isChatGpt) {
        const persistedPatch = chatGptPersistedMetaPatch({
          projectUrl,
          modeIntent
        });
        if (Object.keys(persistedPatch).length) await persistKeyMeta(key, persistedPatch);
      }
      if (show) await onShow?.({ tabId }).catch(() => {});
      return sendJson(res, 200, { ok: true, tabId });
    },

    'POST /tabs/close': async ({ req, res }) => {
      const body = await parseBody(req);
      const tabId = (body.tabId ? String(body.tabId).trim() : '') || null;
      if (!tabId) return sendJson(res, 400, { error: 'missing_tabId' });
      if (tabId === defaultTabId) throw new Error('default_tab_protected');
      await tabs.closeTab(tabId);
      return sendJson(res, 200, { ok: true });
    },

    'POST /dot/*': async ({ req, res, url }) => {
      const operation = url.pathname.slice('/dot/'.length);
      if (!['talk', 'read', 'wait'].includes(operation)) throw new Error('dot_operation_unsupported');
      const body = parseDotOperationRequest(await parseBody(req, { maxBytes: 5_000_000 }), operation, { allowSource: true });
      await runsReady;
      if (operation === 'talk') return sendJson(res, 200, await talkDotAction(body));
      if (operation === 'read') return sendJson(res, 200, await readDotAction(body));
      const abortController = new AbortController();
      res.once('close', () => abortController.abort());
      const deadline = Date.now() + positiveIntOr(body.timeoutMs, 25_000, 30_000);
      while (!abortController.signal.aborted) {
        let batch;
        try { batch = await readDotAction(body); }
        catch (error) {
          if (error.message !== 'tab_busy') throw error;
        }
        if (Date.now() >= deadline) {
          const cursor = parseDotCursor(body.after);
          return sendJson(res, 200, parseDotMessageBatch({ binding: cursor.binding, messages: [], cursor: body.after, hasMore: false, timedOut: true }));
        }
        if (batch?.messages.length || batch?.hasMore) return sendJson(res, 200, batch);
        await new Promise((resolve) => {
          const timer = setTimeout(finish, Math.min(200, Math.max(1, deadline - Date.now())));
          function finish() { clearTimeout(timer); abortController.signal.removeEventListener('abort', finish); resolve(); }
          abortController.signal.addEventListener('abort', finish, { once: true });
        });
      }
      return;
    }
  };
}
