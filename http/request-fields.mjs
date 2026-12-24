import { isIP } from 'node:net';
import path from 'node:path';
import { parseProfileScopeId } from '../conversation-identity.mjs';
import {
  CHATGPT_MODE_INTENTS,
  isChatGptModeIntentOptOut,
  normalizeChatGptModeIntent
} from '../chatgpt-mode-intent.mjs';

export function getTabIdFromUrl(url) {
  const tabId = String(url.searchParams.get('tabId') || '').trim();
  return tabId || null;
}

export function hasScopedTabSelector(body, url = null) {
  return !!(
    trimOrNull(body?.tabId) ||
    trimOrNull(body?.key) ||
    trimOrNull(body?.vendorId) ||
    trimOrNull(body?.model) ||
    (url ? getTabIdFromUrl(url) : null)
  );
}

export function positiveIntOr(value, fallback, max = Number.POSITIVE_INFINITY) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(1, Math.min(max, Math.floor(n)));
}

export function normalizeAbsolutePathList(items, { field } = {}) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(items) ? items : []) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) continue;
    if (!path.isAbsolute(trimmed)) {
      const err = new Error('relative_path_not_allowed');
      err.data = { field: field || null, path: trimmed };
      throw err;
    }
    const resolved = path.resolve(trimmed);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
  }
  return out;
}

export function normalizeAbsoluteSinglePath(value, { field } = {}) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return '';
  if (!path.isAbsolute(trimmed)) {
    const err = new Error('relative_path_not_allowed');
    err.data = { field: field || null, path: trimmed };
    throw err;
  }
  return path.resolve(trimmed);
}

export function normalizeVendorToken(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

// The mode a retry is asked to use instead of the run's own; undefined when
// none is named. Opt-out tokens ('none', 'off', 'skip') skip selection for
// every vendor. For ChatGPT, a value naming no ChatGPT mode is refused before
// anything is reserved, with the code a non-ChatGPT provider gives a mode it
// does not offer. Other vendors take their own mode names, lowercased as their
// queries take them.
export function retryModeIntentOverride(value, { vendorId = null } = {}) {
  const token = trimOrNull(value);
  if (!token) return undefined;
  if (isChatGptModeIntentOptOut(token)) return null;
  if (vendorId && normalizeVendorToken(vendorId) !== 'chatgpt') return token.toLowerCase();
  const intent = normalizeChatGptModeIntent(token, { fallback: null });
  if (intent) return intent;
  const err = new Error('mode_intent_unsupported');
  err.data = { vendorId: 'chatgpt', modeIntent: token.slice(0, 60), supported: [...CHATGPT_MODE_INTENTS, 'none'] };
  throw err;
}

export function trimOrNull(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

// A request over plain HTTP can send its key as a number.
export function requestKey(body) {
  return (body?.key ? String(body.key).trim() : '') || null;
}

// Names for this machine or a private network: localhost (RFC 6761), home.arpa
// (RFC 8375), local (RFC 6762), the ones appendix G of RFC 6762 lists, and
// localdomain, a common default in routers and Linux hosts files.
const PRIVATE_HOST_NAME = /(?:^|\.)(?:localhost|localdomain|home\.arpa|local|intranet|internal|private|corp|home|lan)$/;

// Returns an address a caller may open in a signed-in window. It refuses kinds of
// address and names no sites, because a sign-in can go through a company's own
// host. Only the address is read: a public name that resolves to a private
// address still opens, and so does whatever the page redirects to.
export function parseWindowAddress(value, { field = 'url' } = {}) {
  const refuse = (reason, detail) => {
    const err = new Error('address_not_allowed');
    err.code = 'address_not_allowed';
    err.data = { field, reason };
    err.detail = detail;
    throw err;
  };
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    refuse('malformed_url', `${field} must be a full https address, such as https://chatgpt.com/`);
  }
  if (parsed.protocol !== 'https:') {
    refuse('unsupported_scheme', `a signed-in window opens https addresses only, and ${field} is ${parsed.protocol}`);
  }
  // An IPv6 address has no dot, so it is refused with the single-word names.
  const host = parsed.hostname.replace(/\.+$/, '');
  if (isIP(host) || !host.includes('.') || PRIVATE_HOST_NAME.test(host)) {
    refuse('private_host', `a signed-in window opens https addresses of public host names only, and ${field} names this machine, a private network or a bare IP address`);
  }
  return parsed.href;
}

export function resolveOptionalProfileScope(value) {
  const trimmed = trimOrNull(value);
  return trimmed ? parseProfileScopeId(trimmed) : null;
}

// A caller may choose its query's run id, so it can still find the run when
// its own connection ends before the response does.
export function parseRequestedRunId(value) {
  if (value === undefined || value === null || value === '') return null;
  const id = String(value).trim().toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) throw new Error('invalid_run_id');
  return id;
}

export function assertNoModelIntent(body) {
  const raw = trimOrNull(body?.modelIntent) || trimOrNull(body?.pickerIntent?.model ?? body?.pickerIntent?.modelIntent);
  if (!raw) return;
  const err = new Error('model_intent_unsupported');
  err.data = {
    modelIntent: raw,
    reason: 'modelIntent is per-query only; tab/project defaults must use modeIntent.'
  };
  throw err;
}

export function normalizeQueryModelIntent(body, { isChatGpt = true } = {}) {
  const raw = trimOrNull(body?.modelIntent);
  if (!raw) return null;
  if (isChatGpt && body?.imageGeneration) {
    const err = new Error('model_intent_unsupported');
    err.data = {
      modelIntent: raw,
      reason: 'Image-generation requests use modeIntent only; modelIntent is text-query only.'
    };
    throw err;
  }
  return raw;
}

export const requestSourceForBody = (body) => {
  const raw = String(body?.source || '').trim().toLowerCase();
  if (raw === 'mcp' || raw === 'cli') return 'mcp';
  if (raw === 'ui') return 'ui';
  return 'http';
};
