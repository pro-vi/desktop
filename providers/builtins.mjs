import { chatgptAdapter } from './chatgpt/adapter.mjs';
import { geminiAdapter } from './gemini/adapter.mjs';
import { kimiAdapter } from './kimi/adapter.mjs';
import { hasProviderAdapter, registerProviderAdapter } from './registry.mjs';

export const BUILTIN_PROVIDER_ADAPTERS = Object.freeze([
  chatgptAdapter,
  geminiAdapter,
  kimiAdapter
]);

export function registerBuiltinProviderAdapters({ overwrite = false } = {}) {
  for (const adapter of BUILTIN_PROVIDER_ADAPTERS) {
    if (overwrite || !hasProviderAdapter(adapter.id)) {
      registerProviderAdapter(adapter);
    }
  }
  return BUILTIN_PROVIDER_ADAPTERS;
}
