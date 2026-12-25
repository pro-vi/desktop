import { chatgptLocation } from './chatgpt/location.mjs';
import { geminiLocation } from './gemini/location.mjs';
import { kimiLocation } from './kimi/location.mjs';

// Pure static provider metadata and URL/location parsers with zero browser
// automation imports so identity, persistence, MCP schemas, and UI code never
// pull in runtime controller modules.
export const SUPPORTED_PROVIDER_IDS = Object.freeze(['chatgpt', 'gemini', 'kimi']);

export const PROVIDER_DESCRIPTORS = Object.freeze({
  chatgpt: Object.freeze({
    id: 'chatgpt',
    name: 'ChatGPT',
    defaultUrl: 'https://chatgpt.com/',
    hosts: chatgptLocation.hosts,
    location: chatgptLocation,
    generatesImages: true,
    savesRunImagesInline: false,
    supportsLatestImageDownload: true,
    listsConversations: false
  }),
  gemini: Object.freeze({
    id: 'gemini',
    name: 'Gemini',
    defaultUrl: 'https://gemini.google.com/',
    hosts: geminiLocation.hosts,
    location: geminiLocation,
    generatesImages: true,
    savesRunImagesInline: true,
    supportsLatestImageDownload: false,
    listsConversations: true
  }),
  kimi: Object.freeze({
    id: 'kimi',
    name: 'Kimi',
    defaultUrl: 'https://www.kimi.ai/',
    hosts: kimiLocation.hosts,
    location: kimiLocation,
    generatesImages: false,
    savesRunImagesInline: false,
    supportsLatestImageDownload: false,
    listsConversations: false
  })
});

export function isSupportedProviderId(value) {
  return typeof value === 'string' && Object.hasOwn(PROVIDER_DESCRIPTORS, value);
}

// The one place a site's level is set. A site in PROVIDER_DESCRIPTORS has an
// adapter and takes prompts. Any other can only be opened, used by hand and read.
export function siteSupport(vendorId) {
  return isSupportedProviderId(vendorId) ? 'query' : 'manual';
}

// Without this, a prompt for a site with no adapter would run ChatGPT's page
// steps there. A missing id is not refused: there may be no tab yet, or a saved
// run may not name its site.
export function assertQueryableSite({ vendorId = null, vendorName = null } = {}) {
  if (!vendorId || siteSupport(vendorId) === 'query') return;
  const error = new Error('site_not_queryable');
  error.code = 'site_not_queryable';
  error.data = {
    vendorId,
    vendor: vendorName || vendorId,
    supported: SUPPORTED_PROVIDER_IDS.map((id) => PROVIDER_DESCRIPTORS[id].name)
  };
  throw error;
}

export function parseProviderId(value, { errorCode = 'invalid_provider_id' } = {}) {
  if (!isSupportedProviderId(value)) {
    const error = new Error(errorCode);
    error.code = errorCode;
    error.data = { field: 'provider', value: value ?? null };
    throw error;
  }
  return value;
}

export function getProviderDescriptor(providerId) {
  const id = parseProviderId(providerId, { errorCode: 'unsupported_provider' });
  return PROVIDER_DESCRIPTORS[id];
}

export function listProviderIds() {
  return [...SUPPORTED_PROVIDER_IDS];
}

export function detectProviderFromUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return null;
  let parsed;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.port || parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase();
  for (const id of SUPPORTED_PROVIDER_IDS) {
    if (PROVIDER_DESCRIPTORS[id].hosts.includes(host)) return id;
  }
  return null;
}
