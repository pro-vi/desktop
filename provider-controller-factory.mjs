import { ChatGPTController } from './chatgpt-controller.mjs';
import { createProviderCompatibilityBridge } from './chatgpt-compatibility.mjs';
import { registerBuiltinProviderAdapters } from './providers/builtins.mjs';
import { createProviderController, hasProviderAdapter } from './providers/registry.mjs';

export function createProviderControllerFactory({
  selectors = {},
  selectorOverrides = {},
  chatGptCompatibilityProfile = null,
  compatibilityStore = null,
  browserBackendKind = 'electron',
  stateDir = null,
  serverId = null,
  profileNamespace = 'profile-main',
  onBlockedForTab = null,
  onUnblockedForTab = null,
  onMutationStart = null,
  onMutationResolved = null,
  timings = {}
} = {}) {
  registerBuiltinProviderAdapters();

  return async ({ tabId, page, vendorId, vendorName, recipient }) => {
    const normalizedVendorId = String(vendorId || 'chatgpt').trim().toLowerCase() || 'chatgpt';
    const onBlocked = typeof onBlockedForTab === 'function'
      ? async (st) => await onBlockedForTab(tabId, st)
      : null;
    const onUnblocked = typeof onUnblockedForTab === 'function'
      ? async () => await onUnblockedForTab(tabId)
      : null;

    if (normalizedVendorId !== 'chatgpt' && hasProviderAdapter(normalizedVendorId)) {
      return createProviderController({
        vendorId: normalizedVendorId,
        page,
        tabId,
        vendorName,
        profileNamespace,
        onBlocked,
        onUnblocked,
        onMutationStart,
        onMutationResolved,
        timings
      });
    }

    const compatibilityBridge = chatGptCompatibilityProfile
      ? createProviderCompatibilityBridge({
        vendorId: normalizedVendorId,
        vendorName,
        selectors,
        selectorOverrides,
        profile: chatGptCompatibilityProfile,
        onCompatibilityObservation: compatibilityStore
          ? async (observation) => await compatibilityStore.record(observation)
          : null
      })
      : {};
    const controllerSelectors = compatibilityBridge?.uiContract?.kind === 'chatgpt'
      ? compatibilityBridge.uiContract.legacySelectors
      : selectors;
    const controller = new ChatGPTController({
      tabId,
      page,
      selectors: controllerSelectors,
      vendorId: normalizedVendorId,
      vendorName,
      profileNamespace,
      recipient,
      ...compatibilityBridge,
      compatibilityBackend: browserBackendKind === 'chrome-cdp' ? 'chrome-cdp' : 'electron',
      stateDir,
      onMutationStart,
      onMutationResolved,
      onBlocked,
      onUnblocked,
      timings
    });
    if (serverId) controller.serverId = serverId;
    return controller;
  };
}
