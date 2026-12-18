import {
  conversationUrlForLocation,
  decodePersistedChatGptLocation,
  projectUrlForLocation,
  resolveChatGptLocation
} from './providers/chatgpt/location.mjs';
import { parseChatGptRecipient, parseDotKeyMeta } from './chatgpt-recipient.mjs';

export const CHATGPT_MODE_INTENTS = ['extended-pro', 'thinking', 'instant'];
export const DEFAULT_CHAT_MODE_INTENT = 'extended-pro';
export const DEFAULT_IMAGE_MODE_INTENT = 'thinking';
export const DEFAULT_IMAGE_KEY = 'image-default';

function trimOrNull(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

// A value that asks for no reasoning selection at all.
export function isChatGptModeIntentOptOut(value) {
  const normalized = String(value || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
  return normalized === 'none' || normalized === 'off' || normalized === 'skip';
}

export function normalizeChatGptModeIntent(value, { fallback = DEFAULT_CHAT_MODE_INTENT } = {}) {
  const raw = String(value || '').trim().toLowerCase();
  const normalized = raw.replace(/[^a-z0-9]+/g, '');
  // Explicit opt-out: skip reasoning selection (no fallback).
  if (isChatGptModeIntentOptOut(raw)) return null;
  if (normalized === 'extendedpro' || normalized === 'pro' || normalized === 'extended') return 'extended-pro';
  if (normalized === 'thinking' || normalized === 'reasoning') return 'thinking';
  if (normalized === 'instant' || normalized === 'fast') return 'instant';
  return fallback == null ? null : normalizeChatGptModeIntent(fallback, { fallback: null });
}

export function normalizePersistedChatGptKeyMeta(input) {
  const objectInput = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  if ((Object.hasOwn(objectInput, 'dotBinding') || Object.hasOwn(objectInput, 'dotSubmission')) && objectInput.recipient?.kind !== 'dot') {
    throw new Error('saved_dot_binding_invalid');
  }
  if (Object.hasOwn(objectInput, 'recipient')) {
    const recipient = parseChatGptRecipient(objectInput.recipient);
    if (recipient.kind === 'dot') return parseDotKeyMeta(objectInput);
  }
  const location = decodePersistedChatGptLocation(input);
  return {
    location,
    projectUrl: projectUrlForLocation(location),
    conversationUrl: conversationUrlForLocation(location),
    modeIntent: normalizeChatGptModeIntent(objectInput.modeIntent, { fallback: null })
  };
}

export function resolveChatGptChatProfile({
  key = null,
  tabId = null,
  chatUrl = null,
  projectUrl = null,
  modeIntent = null,
  modelIntent = null,
  skipDefaultModeIntent = false,
  settings = {},
  savedMeta = null
} = {}) {
  const normalizedSavedMeta = normalizePersistedChatGptKeyMeta(savedMeta);
  if (normalizedSavedMeta.recipient?.kind === 'dot') throw new Error('recipient_conflict');
  const normalizedModelIntent = trimOrNull(modelIntent);
  const resolved = resolveChatGptLocation({
    chatUrl: trimOrNull(chatUrl),
    projectUrl: trimOrNull(projectUrl),
    savedMeta: normalizedSavedMeta,
    defaultProjectUrl: trimOrNull(settings.defaultProjectUrl)
  });
  const modeFallback = skipDefaultModeIntent
    ? null
    : (normalizedSavedMeta.modeIntent || settings.defaultChatModeIntent || DEFAULT_CHAT_MODE_INTENT);
  return {
    profile: 'chat',
    imageGeneration: false,
    requestedKey: trimOrNull(key),
    requestedTabId: trimOrNull(tabId),
    location: resolved.location,
    entryTarget: resolved.entryTarget,
    locationSource: resolved.source,
    projectUrl: projectUrlForLocation(resolved.location),
    conversationUrl: conversationUrlForLocation(resolved.location),
    modeIntent: normalizeChatGptModeIntent(modeIntent, { fallback: modeFallback }),
    modelIntent: normalizedModelIntent,
    modelIntentConfirmation: 'ui',
    persistKeyLocation: true
  };
}

export function resolveChatGptImageProfile({
  key = null,
  tabId = null,
  projectUrl = null,
  modeIntent = null,
  modelIntent = null,
  skipDefaultModeIntent = false,
  settings = {}
} = {}) {
  const requestedTabId = trimOrNull(tabId);
  const requestedKey = trimOrNull(key) || (!requestedTabId ? trimOrNull(settings.defaultImageKey) || DEFAULT_IMAGE_KEY : null);
  const modeFallback = skipDefaultModeIntent
    ? null
    : (settings.defaultImageModeIntent || DEFAULT_IMAGE_MODE_INTENT);
  return {
    profile: 'image',
    imageGeneration: true,
    requestedKey,
    requestedTabId,
    projectUrl: trimOrNull(projectUrl) || trimOrNull(settings.defaultImageProjectUrl),
    conversationUrl: null,
    modeIntent: normalizeChatGptModeIntent(modeIntent, { fallback: modeFallback }),
    modelIntent: trimOrNull(modelIntent),
    modelIntentConfirmation: 'ui',
    persistKeyLocation: false
  };
}

export function resolveChatGptQueryProfile({
  imageGeneration = false,
  key = null,
  tabId = null,
  chatUrl = null,
  projectUrl = null,
  modeIntent = null,
  modelIntent = null,
  skipDefaultModeIntent = false,
  settings = {},
  savedMeta = null
} = {}) {
  return imageGeneration
    ? resolveChatGptImageProfile({ key, tabId, projectUrl, modeIntent, modelIntent, skipDefaultModeIntent, settings })
    : resolveChatGptChatProfile({ key, tabId, chatUrl, projectUrl, modeIntent, modelIntent, skipDefaultModeIntent, settings, savedMeta });
}
