import {
  SUPPORTED_PROVIDER_IDS,
  getProviderDescriptor,
  isSupportedProviderId
} from './descriptors.mjs';
import { ProviderCore, validateProviderAdapter } from '../provider-core.mjs';

const adapters = new Map();

export function registerProviderAdapter(adapter) {
  validateProviderAdapter(adapter);
  // Enforce alignment with static descriptors so runtime registry never drifts.
  getProviderDescriptor(adapter.id);
  adapters.set(adapter.id, adapter);
  return adapter;
}

export function unregisterProviderAdapter(vendorId) {
  return adapters.delete(String(vendorId || '').trim().toLowerCase());
}

export function hasProviderAdapter(vendorId) {
  const key = String(vendorId || '').trim().toLowerCase();
  return adapters.has(key);
}

export function getProviderAdapter(vendorId) {
  const key = String(vendorId || '').trim().toLowerCase();
  if (!isSupportedProviderId(key)) {
    const err = new Error('unsupported_provider');
    err.code = 'unsupported_provider';
    err.data = { vendorId: vendorId ?? null, supported: [...SUPPORTED_PROVIDER_IDS] };
    throw err;
  }
  const adapter = adapters.get(key);
  if (!adapter) {
    const err = new Error('provider_adapter_not_registered');
    err.code = 'provider_adapter_not_registered';
    err.data = { vendorId: key };
    throw err;
  }
  return adapter;
}

export function listRegisteredProviderIds() {
  return Object.freeze([...adapters.keys()].sort());
}

export function createProviderController({
  vendorId,
  page,
  adapter = null,
  tabId = null,
  vendorName = null,
  profileNamespace = 'profile-main',
  onBlocked = null,
  onUnblocked = null,
  onMutationStart = null,
  onMutationResolved = null,
  timings = {}
} = {}) {
  const resolvedAdapter = adapter || getProviderAdapter(vendorId);
  return new ProviderCore({
    page,
    adapter: resolvedAdapter,
    tabId,
    vendorId: vendorId || resolvedAdapter.id,
    vendorName: vendorName || resolvedAdapter.name,
    profileNamespace,
    onBlocked,
    onUnblocked,
    onMutationStart,
    onMutationResolved,
    timings
  });
}
