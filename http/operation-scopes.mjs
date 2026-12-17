import { trimOrNull } from './request-fields.mjs';
import { advisoryTabIdForRequest, getTabMeta } from './tab-targets.mjs';

// Reserves the key, tab and vendor scopes an operation works on, so two
// operations never use one tab at the same time.

export function createOperationScopes({ tabs, defaultTabId, vendors, operationScopes }) {
  const requestScopeForBody = (body, { overrideKey = null } = {}) => {
    const key = trimOrNull(overrideKey) || (body?.key ? String(body.key).trim() : '');
    if (key) return `key:${key}`;
    const tabId = body?.tabId ? String(body.tabId).trim() : '';
    if (tabId) return `tab:${tabId}`;
    const vendorId = body?.vendorId ? String(body.vendorId).trim() : '';
    if (vendorId) return `vendor:${vendorId}`;
    const model = body?.model ? String(body.model).trim() : '';
    if (model) return `vendor:${model}`;
    return `tab:${defaultTabId}`;
  };

  const scopesForListedTab = (tabIdValue) => {
    const tabId = trimOrNull(tabIdValue);
    if (!tabId) return [];
    const scopes = [`tab:${tabId}`];
    const tabKey = trimOrNull(getTabMeta(tabs, tabId)?.key);
    if (tabKey) scopes.push(`key:${tabKey}`);
    return scopes;
  };

  const distinctScopes = (...groups) => Array.from(new Set(
    groups.flat().filter((scope) => typeof scope === 'string' && scope.trim())
  ));

  const requestOperationScopes = (body, { overrideKey = null, requestUrl = null } = {}) => {
    const scope = requestScopeForBody(body, { overrideKey });
    const advisoryTabId = advisoryTabIdForRequest({
      tabs,
      defaultTabId,
      body,
      url: requestUrl,
      vendors,
      overrideKey
    });
    return {
      scope,
      advisoryTabId,
      scopes: distinctScopes(scope, scopesForListedTab(advisoryTabId))
    };
  };

  const reserveOperationScopes = ({ heldScopes, scopes, operation, tabId = null }) => {
    const additions = distinctScopes(scopes).filter((scope) => !heldScopes.has(scope));
    for (const scope of additions) assertScopeNotBusy(scope);
    for (const scope of additions) {
      if (reserveScope(scope, { ...operation, ...(tabId ? { tabId } : {}), scope }) === true) {
        heldScopes.add(scope);
      }
    }
  };

  const releaseOperationScopes = (heldScopes, operationId) => {
    for (const scope of heldScopes) clearScope(scope, operationId);
    heldScopes.clear();
  };

  const assertScopeNotBusy = (scope) => {
    operationScopes.assertAvailable(scope);
  };

  const reserveScope = (scope, item) => {
    if (!scope || !item) return;
    return operationScopes.reserve(scope, item);
  };

  const clearScope = (scope, expectedId = null) => {
    if (!scope) return;
    const released = operationScopes.release(scope, expectedId);
    // Idle time counts from the end of a tab's last operation, not its start.
    if (released && scope.startsWith('tab:')) tabs.touchTab?.(scope.slice('tab:'.length));
    return released;
  };

  return {
    scopesForListedTab, distinctScopes, requestOperationScopes, reserveOperationScopes,
    releaseOperationScopes
  };
}
