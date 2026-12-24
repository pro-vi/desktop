import crypto from 'node:crypto';
import { parseChatGptRecipient } from '../chatgpt-recipient.mjs';
import { normalizeChatGptModeIntent } from '../chatgpt-mode-intent.mjs';
import { chatGptProjectIdFromUrl } from '../providers/chatgpt/location.mjs';
import { assertQueryableSite, detectProviderFromUrl } from '../providers/descriptors.mjs';
import { getTabIdFromUrl, normalizeVendorToken, parseWindowAddress, requestKey, trimOrNull } from './request-fields.mjs';
import { assertServedLocation, scopedConversationKeyFromUrl } from './conversation-locations.mjs';

// Chooses the vendor and tab for a request or a saved run, brings the tab to the
// run's conversation or project, and runs work on the tab's controller.

export async function runExclusive(controller, fn) {
  if (controller && typeof controller.runExclusive === 'function') return await controller.runExclusive(fn);
  return await fn();
}

export const finalizeCompatibilityTerminal = async (controller, capabilityId, terminal) => {
  if (typeof controller?.finalizeCompatibilityTerminal !== 'function') return { accepted: false, reason: 'unsupported' };
  try {
    return await controller.finalizeCompatibilityTerminal(capabilityId, terminal);
  } catch {
    return { accepted: false, reason: 'observation-sink-failed' };
  }
};

export function envShowTabsDefault() {
  const v = String(process.env.AGENTIFY_DESKTOP_SHOW_TABS || '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

function builtinChatGPTVendor() {
  return { id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/' };
}

function findVendor(selector, vendors) {
  const token = normalizeVendorToken(selector);
  const rows = Array.isArray(vendors) ? vendors : [];
  if (!rows.length && token === 'chatgpt') return builtinChatGPTVendor();
  return rows.find((item) => {
    const id = normalizeVendorToken(item?.id || '');
    const name = normalizeVendorToken(item?.name || '');
    return token && (token === id || token === name);
  });
}

export function resolveVendor({ body, vendors = [] } = {}) {
  const raw = String(body?.vendorId || body?.model || '').trim();
  if (!raw) return null;
  const found = findVendor(raw, vendors);
  if (!found) {
    const err = new Error('invalid_vendor');
    err.data = { vendor: raw };
    throw err;
  }
  return found;
}

export function defaultVendor(vendors = []) {
  const rows = Array.isArray(vendors) ? vendors : [];
  return rows.find((item) => String(item?.id || '').trim() === 'chatgpt') || rows[0] || builtinChatGPTVendor();
}

// Every explicit selector must agree with the URL, including when another
// selector already names the right provider. Check before reserving a tab.
export function resolveBodyWithChatUrlVendor({
  body,
  url = null,
  tabs,
  defaultTabId = null,
  vendors = [],
  entryTarget = null,
  mismatchCode = 'invalid_provider_url'
} = {}) {
  const suppliedChatUrl = trimOrNull(body?.chatUrl);
  if (!suppliedChatUrl) return body;
  const urlProvider = entryTarget?.provider || detectProviderFromUrl(suppliedChatUrl);
  if (!urlProvider) {
    const error = new Error('invalid_provider_url');
    error.code = 'invalid_provider_url';
    error.data = { field: 'chatUrl', reason: 'unsupported_provider_url' };
    throw error;
  }
  const checkProvider = (vendorId, reason, fields = {}) => {
    if (!vendorId || normalizeVendorToken(vendorId) === normalizeVendorToken(urlProvider)) return;
    const error = new Error(mismatchCode);
    error.code = mismatchCode;
    error.data = { ...fields, vendorId, urlProvider, reason };
    throw error;
  };
  for (const selector of [body.vendorId, body.model]) {
    if (!trimOrNull(selector)) continue;
    const vendor = resolveVendor({ body: { vendorId: selector }, vendors });
    checkProvider(vendor.id, 'vendor_url_mismatch');
  }
  const tabId = trimOrNull(body.tabId) || (url ? getTabIdFromUrl(url) : null);
  const key = trimOrNull(body.key);
  if (tabId) checkProvider(getTabMeta(tabs, tabId)?.vendorId, 'tab_url_mismatch', { tabId });
  if (key) {
    const keyedTab = tabs?.listTabs?.()?.find((item) => item?.key === key);
    checkProvider(keyedTab?.vendorId, 'key_url_mismatch', { key });
  }
  if (!tabId && !key && urlProvider === 'chatgpt' && !body.vendorId && !body.model) {
    const defaultMeta = defaultTabId ? getTabMeta(tabs, defaultTabId) : null;
    if (!defaultMeta?.vendorId && !defaultMeta?.url) return body;
  }
  return { ...body, vendorId: urlProvider };
}

export function chatGptTabMetaPatch({ projectUrl, modeIntent } = {}) {
  const patch = {};
  if (projectUrl) patch.projectUrl = projectUrl;
  if (modeIntent) patch.modeIntent = modeIntent;
  return patch;
}

// Returns where a saved run goes back to: its conversation, or else its project. Its
// record can hold an address from before parseWindowAddress, so this throws when the
// run would open one that is refused; call it before a tab opens. A refused project
// behind a conversation becomes null, or the tab would keep it and open it for a
// later request. So does a project on any site but ChatGPT, where there are none.
export function parseSavedRunLocation({ vendorId, conversationUrl, projectUrl }) {
  if (conversationUrl) parseWindowAddress(conversationUrl, { field: 'conversationUrl' });
  if (normalizeVendorToken(vendorId || 'chatgpt') !== 'chatgpt') return { conversationUrl, projectUrl: null };
  try {
    if (projectUrl) parseWindowAddress(projectUrl, { field: 'projectUrl' });
    return { conversationUrl, projectUrl };
  } catch (error) {
    if (!conversationUrl) throw error;
    return { conversationUrl, projectUrl: null };
  }
}

function listedTabMatchesModeIntent(tab, modeIntent) {
  const expected = normalizeChatGptModeIntent(modeIntent, { fallback: null });
  if (!expected) return true;
  return normalizeChatGptModeIntent(tab?.modeIntent, { fallback: null }) === expected;
}

function listedTabMatchesVendor(tab, vendor) {
  if (!vendor) return true;
  const tabVendor = normalizeVendorToken(tab?.vendorId || '');
  const requestedVendor = normalizeVendorToken(vendor?.id || '');
  if (tabVendor && requestedVendor) return tabVendor === requestedVendor;
  const tabUrl = String(tab?.url || '').trim();
  const requestedUrl = String(vendor?.url || '').trim();
  if (tabUrl && requestedUrl) return tabUrl.startsWith(requestedUrl) || requestedUrl.startsWith(tabUrl);
  return false;
}

export function advisoryTabIdForRequest({ tabs, defaultTabId, body, url, vendors = [], overrideKey = null }) {
  const explicitTabId = (body?.tabId ? String(body.tabId).trim() : '') || getTabIdFromUrl(url) || null;
  if (explicitTabId) return explicitTabId;
  const key = trimOrNull(overrideKey) || requestKey(body);
  const rows = Array.isArray(tabs?.listTabs?.()) ? tabs.listTabs() : [];
  if (key) return rows.find((item) => item?.key === key)?.id || null;
  const explicitVendor = resolveVendor({ body, vendors });
  if (!explicitVendor) return defaultTabId;
  const defaultMeta = rows.find((item) => String(item?.id || '') === String(defaultTabId || '')) || null;
  if (listedTabMatchesVendor(defaultMeta, explicitVendor)) return defaultTabId;
  const vendorKey = `vendor:${explicitVendor.id}`;
  return rows.find((item) => item?.key === vendorKey)?.id || null;
}

const siteHost = (value) => {
  try { return new URL(value).hostname.replace(/^www\./, ''); } catch { return null; }
};

// Call this before a tab opens or a run is recorded. It checks every site the
// request names, and the tab advisoryTabIdForRequest picks for it.
export function assertQueryableRequest({ tabs, defaultTabId, body, url, vendors = [], overrideKey = null }) {
  const chatHost = siteHost(body?.chatUrl);
  const named = [
    findVendor(body?.vendorId, vendors),
    findVendor(body?.model, vendors),
    chatHost && vendors?.find((item) => siteHost(item?.url) === chatHost)
  ];
  for (const site of named) if (site) assertQueryableSite({ vendorId: site.id, vendorName: site.name });
  assertQueryableTab(tabs, advisoryTabIdForRequest({ tabs, defaultTabId, body, url, vendors, overrideKey }));
}

export function assertQueryableTab(tabs, tabId) {
  assertQueryableSite(getTabMeta(tabs, tabId) ?? {});
}

// beforeEnsureTab(vendor) runs before resolveTab asks for a tab it may open,
// so a caller can refuse a vendor without loading its page.
export async function resolveTab({ tabs, defaultTabId, body, url, showTabsByDefault = false, createIfMissing = true, vendors = [], beforeEnsureTab = null }) {
  const tabId = (body?.tabId ? String(body.tabId).trim() : '') || getTabIdFromUrl(url) || null;
  const key = requestKey(body);
  const name = (body?.name ? String(body.name).trim() : '') || null;
  const recipient = Object.hasOwn(body || {}, 'recipient') ? parseChatGptRecipient(body.recipient) : undefined;
  const explicitVendor = recipient?.kind === 'dot' ? builtinChatGPTVendor() : resolveVendor({ body, vendors });
  const vendor = explicitVendor || defaultVendor(vendors);
  if (tabId) return tabId;
  if (key) {
    if (!createIfMissing) {
      const existing = (tabs.listTabs?.() || []).find((t) => t?.key === key);
      if (explicitVendor && existing?.id && !listedTabMatchesVendor(existing, explicitVendor)) throw new Error('key_vendor_mismatch');
      if (existing?.id) return existing.id;
      throw new Error('tab_not_found');
    }
    beforeEnsureTab?.(vendor);
    return await tabs.ensureTab({
      key,
      name,
      show: envShowTabsDefault() || showTabsByDefault,
      url: recipient?.kind === 'dot' ? recipient.dotUrl : vendor?.url,
      vendorId: vendor?.id,
      vendorName: vendor?.name,
      ...(recipient ? { recipient } : {})
    });
  }
  if (explicitVendor) {
    const rows = Array.isArray(tabs.listTabs?.()) ? tabs.listTabs() : [];
    const defaultTab = rows.find((item) => String(item?.id || '') === String(defaultTabId || '')) || null;
    if (listedTabMatchesVendor(defaultTab, explicitVendor)) return defaultTabId;
    if (!createIfMissing) throw new Error('tab_not_found');
    beforeEnsureTab?.(explicitVendor);
    return await tabs.ensureTab({
      key: `vendor:${explicitVendor.id}`,
      name: explicitVendor.name || explicitVendor.id,
      show: envShowTabsDefault() || showTabsByDefault,
      url: explicitVendor.url,
      vendorId: explicitVendor.id,
      vendorName: explicitVendor.name
    });
  }
  return defaultTabId;
}

export function getTabMeta(tabs, tabId) {
  const rows = Array.isArray(tabs?.listTabs?.()) ? tabs.listTabs() : [];
  return rows.find((row) => String(row?.id || '') === String(tabId || '')) || null;
}

export function createTabTargets({
  tabs, defaultTabId, vendors, projectsReady, getPersistedKeyMeta, scopesForListedTab, distinctScopes,
  reserveOperationScopes, releaseOperationScopes, assertTabNotBusy, patchActiveQuery
}) {
  const assertChatTarget = async (body, requestUrl) => {
    await projectsReady;
    const key = body?.key ? String(body.key).trim() : null;
    const tabId = advisoryTabIdForRequest({ tabs, defaultTabId, body, url: requestUrl, vendors });
    const keyedTab = key ? (tabs.listTabs?.() || []).find((row) => row?.key === key) : null;
    if ((key && getPersistedKeyMeta(key)?.recipient?.kind === 'dot') || (keyedTab?.recipient?.kind === 'dot') || (tabId && getTabMeta(tabs, tabId)?.recipient?.kind === 'dot')) throw new Error('recipient_conflict');
  };

  const vendorForId = (vendorId) => {
    const token = normalizeVendorToken(vendorId || '');
    if (!token) return defaultVendor(vendors);
    return vendors.find((item) => normalizeVendorToken(item?.id || '') === token) || defaultVendor(vendors);
  };

  const resolveRunTab = async ({ run, show = false, initialTabUrl = null } = {}) => {
    const vendor = vendorForId(run?.vendorId);
    const key = String(run?.key || '').trim() || null;
    if (key) {
      return await tabs.ensureTab({
        key,
        name: key,
        show,
        url: initialTabUrl || vendor?.url,
        vendorId: vendor?.id || run?.vendorId || null,
        vendorName: vendor?.name || run?.vendorName || null,
        projectUrl: run?.projectUrl || null,
        modeIntent: run?.modeIntent || null,
        modelIntent: run?.modelIntent || null
      });
    }
    const rows = Array.isArray(tabs.listTabs?.()) ? tabs.listTabs() : [];
    const advisoryTab = run?.tabId ? rows.find((item) => String(item?.id || '') === String(run.tabId || '')) || null : null;
    if (advisoryTab) {
      return advisoryTab.id;
    }
    const vendorTab = vendor
      ? rows.find((item) => {
        if (!listedTabMatchesVendor(item, vendor)) return false;
        if (!listedTabMatchesModeIntent(item, run?.modeIntent || null)) return false;
        if (!run?.projectUrl) return true;
        return String(item?.projectUrl || '').trim() === String(run.projectUrl || '').trim();
      }) || rows.find((item) =>
        listedTabMatchesVendor(item, vendor) &&
        listedTabMatchesModeIntent(item, run?.modeIntent || null)
      ) || null
      : null;
    if (vendorTab) {
      return vendorTab.id;
    }
    if (vendor) {
      return await tabs.createTab({
        name: run?.vendorName || vendor.name || vendor.id,
        show,
        url: initialTabUrl || vendor.url,
        vendorId: vendor.id,
        vendorName: vendor.name,
        projectUrl: run?.projectUrl || null,
        modeIntent: run?.modeIntent || null,
        modelIntent: run?.modelIntent || null
      });
    }
    return defaultTabId;
  };

  const ensureRunLocation = async ({ controller, tabId, timeoutMs, conversationUrl, projectUrl }) => {
    const targetConversation = String(conversationUrl || '').trim() || null;
    const targetProject = String(projectUrl || '').trim() || null;
    const readUrl = async () => typeof controller.getUrl === 'function' ? await controller.getUrl().catch(() => '') : '';
    const currentUrl = await readUrl();
    // Readiness only proves that some composer is visible. The tab can leave the
    // target while it waits (a redirect, or a person using the shown window), and a
    // prompt sent from there lands in another conversation.
    const assertServedRunLocation = async (idOf, target) => assertServedLocation({
      idOf,
      target,
      servedUrl: await readUrl(),
      code: 'run_location_mismatch'
    });
    if (targetConversation) {
      if (currentUrl !== targetConversation) {
        patchActiveQuery(tabId, { phase: 'resuming_conversation' });
        await controller.navigate(targetConversation);
        if (typeof controller.ensureReady === 'function') await controller.ensureReady({ timeoutMs });
      }
      await assertServedRunLocation(scopedConversationKeyFromUrl, targetConversation);
      return;
    }
    if (targetProject) {
      const projectBase = targetProject.replace(/\/project\/?$/, '');
      if (!currentUrl.startsWith(projectBase)) {
        patchActiveQuery(tabId, { phase: 'navigating_to_project' });
        await controller.navigate(targetProject);
        if (typeof controller.ensureReady === 'function') await controller.ensureReady({ timeoutMs });
      }
      await assertServedRunLocation(chatGptProjectIdFromUrl, targetProject);
    }
  };

  const assertResearchTab = (tabId) => {
    const tabMeta = getTabMeta(tabs, tabId);
    const vendorId = normalizeVendorToken(tabMeta?.vendorId || '');
    if (vendorId === 'chatgpt') return tabMeta || null;
    const err = new Error('research_requires_chatgpt');
    err.data = { tabId, vendorId: tabMeta?.vendorId || null };
    throw err;
  };

  // Brings a tab to a run's saved conversation (or project) under the run's
  // operation scopes, then runs `atLocation` in the same exclusive controller
  // section, so nothing can move the tab between arriving and `atLocation`.
  const withRunLocation = async ({ run, kind, timeoutMs }, atLocation = async () => null) => {
    const savedMeta = getPersistedKeyMeta(run.key);
    const imageGeneration = !!run?.logicalRequest?.imageGeneration;
    const resolvedRun = {
      ...run,
      ...parseSavedRunLocation({
        vendorId: run.vendorId,
        projectUrl: run.projectUrl || savedMeta?.projectUrl || null,
        conversationUrl: run.conversationUrl || (imageGeneration ? null : savedMeta?.conversationUrl || null)
      }),
      modeIntent: run.modeIntent || run.logicalRequest?.modeIntent || savedMeta?.modeIntent || null,
      modelIntent: run.modelIntent || run.logicalRequest?.modelIntent || null
    };
    const scope = resolvedRun.key
      ? `key:${resolvedRun.key}`
      : resolvedRun.tabId
        ? `tab:${resolvedRun.tabId}`
        : resolvedRun.vendorId
          ? `vendor:${resolvedRun.vendorId}`
          : `run:${resolvedRun.id}`;
    const rows = Array.isArray(tabs.listTabs?.()) ? tabs.listTabs() : [];
    const runVendor = vendorForId(resolvedRun.vendorId);
    const advisoryTabId = resolvedRun.key
      ? (rows.find((item) => item?.key === resolvedRun.key)?.id || null)
      : resolvedRun.tabId
        ? (rows.find((item) => String(item?.id || '') === String(resolvedRun.tabId))?.id || null)
        : runVendor
          ? (rows.find((item) =>
            listedTabMatchesVendor(item, runVendor) &&
            listedTabMatchesModeIntent(item, resolvedRun.modeIntent || null) &&
            (!resolvedRun.projectUrl || String(item?.projectUrl || '').trim() === String(resolvedRun.projectUrl).trim())
          )?.id || null)
          : null;
    const initialScopes = distinctScopes(scope, scopesForListedTab(advisoryTabId));
    const op = {
      id: crypto.randomUUID(),
      kind,
      tabId: null,
      startedAt: Date.now(),
      source: 'ui',
      phase: 'resolving_tab',
      scope
    };
    const heldScopes = new Set();
    reserveOperationScopes({ heldScopes, scopes: initialScopes, operation: op });
    let tabId = null;
    try {
      tabId = await resolveRunTab({ run: resolvedRun, show: false });
      assertTabNotBusy(tabId);
      reserveOperationScopes({ heldScopes, scopes: scopesForListedTab(tabId), operation: op, tabId });
      const patch = chatGptTabMetaPatch({ projectUrl: resolvedRun.projectUrl || null, modeIntent: resolvedRun.modeIntent || null });
      if (Object.keys(patch).length) tabs.updateTabMeta?.(tabId, patch);
      const controller = tabs.getControllerById(tabId);
      const value = await runExclusive(controller, async () => {
        await ensureRunLocation({
          controller,
          tabId,
          timeoutMs,
          conversationUrl: resolvedRun.conversationUrl || null,
          projectUrl: resolvedRun.projectUrl || null
        });
        return await atLocation({ controller });
      });
      return { tabId, run: resolvedRun, value };
    } finally {
      releaseOperationScopes(heldScopes, op.id);
    }
  };

  return { assertChatTarget, resolveRunTab, ensureRunLocation, assertResearchTab, withRunLocation };
}
