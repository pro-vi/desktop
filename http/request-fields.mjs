import path from 'node:path';
import {
  CHATGPT_MODE_INTENTS,
  isChatGptModeIntentOptOut,
  normalizeChatGptModeIntent,
  normalizeChatGptModelIntent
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
// none is named. For ChatGPT, none skips selection as on a query, and a value
// naming no ChatGPT mode is refused before anything is reserved, with the code
// a one-shot site gives a mode it does not offer. Other vendors take their own
// mode names, lowercased as their queries take them.
export function retryModeIntentOverride(value, { vendorId = null } = {}) {
  const token = trimOrNull(value);
  if (!token) return undefined;
  if (vendorId && normalizeVendorToken(vendorId) !== 'chatgpt') return token.toLowerCase();
  if (isChatGptModeIntentOptOut(token)) return null;
  const intent = normalizeChatGptModeIntent(token, { fallback: null });
  if (intent) return intent;
  const err = new Error('mode_intent_unsupported');
  err.data = { vendorId: 'chatgpt', modeIntent: token.slice(0, 60), supported: [...CHATGPT_MODE_INTENTS, 'none'] };
  throw err;
}

export function trimOrNull(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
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
  const raw = trimOrNull(body?.modelIntent);
  if (!raw) return;
  const err = new Error('model_intent_unsupported');
  err.data = {
    modelIntent: raw,
    normalizedModelIntent: normalizeChatGptModelIntent(raw, { fallback: null }),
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
      normalizedModelIntent: normalizeChatGptModelIntent(raw, { fallback: null }),
      reason: 'Image-generation requests use modeIntent only; modelIntent is text-query only.'
    };
    throw err;
  }
  if (!isChatGpt) return raw;
  return normalizeChatGptModelIntent(raw, { fallback: null }) || raw;
}

export function parseQueryPickerFields(body) {
  const out = {};
  if (body && typeof body === 'object') {
    if (Object.hasOwn(body, 'effort') && body.effort !== undefined) {
      out.effort = body.effort;
    }
    if (Object.hasOwn(body, 'surface') && body.surface !== undefined) {
      out.surface = body.surface;
    }
    if (Object.hasOwn(body, 'fast') && body.fast !== undefined) {
      out.fast = body.fast;
    }
  }
  return out;
}

export const trimPreview = (value, max = 140) => {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

export const requestSourceForBody = (body) => {
  const raw = String(body?.source || '').trim().toLowerCase();
  if (raw === 'mcp' || raw === 'cli') return 'mcp';
  if (raw === 'ui') return 'ui';
  return 'http';
};
