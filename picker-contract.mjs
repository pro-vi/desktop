import { assertNoForbiddenSecrets, sanitizeErrorPayload } from './privacy-projection.mjs';
import { isSupportedProviderId } from './providers/descriptors.mjs';

export const WORKSPACE_SURFACES = Object.freeze(['chat', 'work']);
export const PICKER_VERIFICATION_STATUSES = Object.freeze([
  'observed',
  'composer_confirmed',
  'unverified',
  'mismatch'
]);
export const PICKER_AXES = Object.freeze(['model', 'effort', 'surface', 'fast']);

const SUNSET_BADGE_PATTERN = /\s+leaving\s+on\s+[a-z]+\s+\d{1,2}\s*$/i;
const OPT_OUT_MODE_ALIASES = new Set(['none', 'off', 'skip']);

export function pickerError(code, data = {}) {
  const err = new Error(code);
  err.code = code;
  const safeData = sanitizeErrorPayload({ code, message: code, data }).data;
  err.data = safeData || {};
  assertNoForbiddenSecrets(err.data, { field: 'pickerError.data' });
  return err;
}

export function normalizeOptionLabel(label) {
  return String(label || '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(SUNSET_BADGE_PATTERN, '')
    .trim();
}

function parseOptionalModelString(value, field) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw pickerError('picker_intent_conflict', { field, reason: 'invalid_type' });
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 160) throw pickerError('picker_intent_conflict', { field, reason: 'too_long' });
  return trimmed;
}

// Preserves numeric 0 verbatim (never falsy-coerced to null).
function parseOptionalEffort(value, field) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0 || value > 20) {
      throw pickerError('effort_intent_unsupported', { field, requested: value, reason: 'out_of_range' });
    }
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (Number.isSafeInteger(numeric) && numeric >= 0 && numeric <= 20) return numeric;
    }
    if (trimmed.length > 80) throw pickerError('effort_intent_unsupported', { field, reason: 'too_long' });
    return trimmed;
  }
  throw pickerError('effort_intent_unsupported', { field, reason: 'invalid_type' });
}

function parseOptionalSurface(value, field) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw pickerError('picker_intent_conflict', { field, reason: 'invalid_type' });
  const normalized = value.trim().toLowerCase();
  if (!normalized) return null;
  if (!WORKSPACE_SURFACES.includes(normalized)) {
    throw pickerError('surface_incompatible_with_model', {
      field,
      requested: value,
      supported: [...WORKSPACE_SURFACES]
    });
  }
  return normalized;
}

// Preserves explicit false verbatim (never falsy-coerced to null).
function parseOptionalFast(value, field) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'boolean') {
    throw pickerError('fast_toggle_unsupported', { field, requested: value, reason: 'boolean_required' });
  }
  return value;
}

function valuesConflict(left, right) {
  if (left === null || right === null) return false;
  if (typeof left === 'string' && typeof right === 'string') {
    return left.trim().toLowerCase() !== right.trim().toLowerCase();
  }
  return left !== right;
}

// Unified wire parser for HTTP, MCP, stored keys, and retries.
// Keeps `model` as the existing vendor/tab hint; parses `modelIntent`, `effort`
// (preserving numeric 0), workspace `surface` (`chat` | `work`), `fast`
// (preserving explicit `false`), legacy `modeIntent`, and optional nested
// `pickerIntent`, rejecting conflicting combinations before browser dispatch.
export function parsePickerRequest(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw pickerError('picker_intent_conflict', { field: 'request', reason: 'expected_object' });
  }
  const nested = input.pickerIntent !== undefined && input.pickerIntent !== null ? input.pickerIntent : null;
  if (nested !== null && (typeof nested !== 'object' || Array.isArray(nested))) {
    throw pickerError('picker_intent_conflict', { field: 'pickerIntent', reason: 'expected_object' });
  }

  const topModel = parseOptionalModelString(input.modelIntent, 'modelIntent');
  const nestedModel = nested ? parseOptionalModelString(nested.model ?? nested.modelIntent, 'pickerIntent.model') : null;
  if (valuesConflict(topModel, nestedModel)) {
    throw pickerError('picker_intent_conflict', { axis: 'model', fields: ['modelIntent', 'pickerIntent.model'] });
  }

  const topEffort = parseOptionalEffort(input.effort, 'effort');
  const nestedEffort = nested ? parseOptionalEffort(nested.effort, 'pickerIntent.effort') : null;
  if (valuesConflict(topEffort, nestedEffort)) {
    throw pickerError('picker_intent_conflict', { axis: 'effort', fields: ['effort', 'pickerIntent.effort'] });
  }

  const topSurface = parseOptionalSurface(input.surface, 'surface');
  const nestedSurface = nested ? parseOptionalSurface(nested.surface, 'pickerIntent.surface') : null;
  if (valuesConflict(topSurface, nestedSurface)) {
    throw pickerError('picker_intent_conflict', { axis: 'surface', fields: ['surface', 'pickerIntent.surface'] });
  }

  const topFast = parseOptionalFast(input.fast, 'fast');
  const nestedFast = nested ? parseOptionalFast(nested.fast, 'pickerIntent.fast') : null;
  if (valuesConflict(topFast, nestedFast)) {
    throw pickerError('picker_intent_conflict', { axis: 'fast', fields: ['fast', 'pickerIntent.fast'] });
  }

  const topModeIntent = typeof input.modeIntent === 'string' && input.modeIntent.trim()
    ? input.modeIntent.trim().toLowerCase()
    : null;
  const nestedModeRaw = nested ? (nested.modeIntent ?? nested.legacyModeIntent) : null;
  const nestedModeIntent = typeof nestedModeRaw === 'string' && nestedModeRaw.trim()
    ? nestedModeRaw.trim().toLowerCase()
    : null;
  if (valuesConflict(topModeIntent, nestedModeIntent)) {
    throw pickerError('picker_intent_conflict', { axis: 'mode', fields: ['modeIntent', 'pickerIntent.modeIntent'] });
  }
  const rawModeIntent = topModeIntent !== null ? topModeIntent : nestedModeIntent;
  const isModeOptOut = rawModeIntent !== null && OPT_OUT_MODE_ALIASES.has(rawModeIntent);
  const nestedOptOut = nested?.optOut === true;
  const optOut = isModeOptOut || nestedOptOut;
  const legacyModeIntent = rawModeIntent && !isModeOptOut ? rawModeIntent : null;

  const model = topModel !== null ? topModel : nestedModel;
  const effort = topEffort !== null ? topEffort : nestedEffort;
  const surface = topSurface !== null ? topSurface : nestedSurface;
  const fast = topFast !== null ? topFast : nestedFast;

  if (optOut && (model !== null || effort !== null || surface !== null || fast !== null || legacyModeIntent !== null)) {
    throw pickerError('picker_intent_conflict', {
      reason: 'opt_out_conflicts_with_explicit_axis',
      fields: ['modeIntent', 'pickerIntent']
    });
  }

  return Object.freeze({
    model,
    effort,
    surface,
    fast,
    optOut,
    legacyModeIntent
  });
}

export function hasExplicitPickerRequest(intent) {
  if (!intent || typeof intent !== 'object') return false;
  return (
    intent.model !== null ||
    intent.effort !== null ||
    intent.surface !== null ||
    intent.fast !== null ||
    intent.legacyModeIntent !== null
  );
}

export function mergeResolvedLegacyAliases(intent, aliasPatch = null) {
  if (!aliasPatch || typeof aliasPatch !== 'object') return intent;
  const merged = {
    model: intent.model !== null ? intent.model : (aliasPatch.model ?? null),
    effort: intent.effort !== null ? intent.effort : (aliasPatch.effort ?? null),
    surface: intent.surface !== null ? intent.surface : (aliasPatch.surface ?? null),
    fast: intent.fast !== null ? intent.fast : (aliasPatch.fast ?? null),
    optOut: intent.optOut,
    legacyModeIntent: intent.legacyModeIntent
  };
  // Reject explicit contradiction between legacyModeIntent and caller-pinned axes.
  for (const axis of PICKER_AXES) {
    if (
      intent[axis] !== null &&
      aliasPatch[axis] !== undefined &&
      aliasPatch[axis] !== null &&
      valuesConflict(intent[axis], aliasPatch[axis])
    ) {
      throw pickerError('picker_intent_conflict', {
        axis,
        reason: 'legacy_mode_conflicts_with_axis',
        requested: intent[axis],
        legacyModeIntent: intent.legacyModeIntent
      });
    }
  }
  return Object.freeze(merged);
}

export function createAxisVerification({
  requested = null,
  actual = undefined,
  confirmedBeforeSend = null,
  afterAnswer = null,
  status = 'unverified',
  source = null
} = {}) {
  if (!PICKER_VERIFICATION_STATUSES.includes(status)) {
    throw pickerError('picker_confirmation_failed', { reason: 'invalid_verification_status', status });
  }
  return Object.freeze({
    requested: requested ?? null,
    ...(actual !== undefined ? { actual } : {}),
    confirmedBeforeSend: confirmedBeforeSend ?? null,
    afterAnswer: afterAnswer ?? null,
    status,
    source: typeof source === 'string' && source.trim() ? source.trim() : null
  });
}

export function createPickerVerification({
  model = null,
  effort = null,
  surface = null,
  fast = null
} = {}) {
  return Object.freeze({
    model: model ? createAxisVerification(model) : null,
    effort: effort ? createAxisVerification(effort) : null,
    surface: surface ? createAxisVerification(surface) : null,
    fast: fast ? createAxisVerification(fast) : null
  });
}

export function degradedFromPickerVerification(verification) {
  if (!verification || typeof verification !== 'object') return null;
  const drifted = {};
  for (const axis of PICKER_AXES) {
    const entry = verification[axis];
    if (entry?.status === 'mismatch') {
      drifted[axis] = {
        requested: entry.requested,
        confirmedBeforeSend: entry.confirmedBeforeSend,
        afterAnswer: entry.afterAnswer,
        source: entry.source
      };
    }
  }
  return Object.keys(drifted).length > 0 ? drifted : null;
}

function normalizeTriState(value) {
  if (value === true || value === false) return value;
  return 'unknown';
}

function normalizeImpliedSurface(value) {
  if (value === 'chat' || value === 'work') return value;
  return 'unknown';
}

export function createProviderOptionsSnapshot({
  vendorId,
  tabId = null,
  url = '',
  discoveredAt = new Date().toISOString(),
  current = {},
  models = [],
  efforts = [],
  accountLimited = false,
  accountLimitedUntil = [],
  surfaces = [],
  tools = []
} = {}) {
  if (!isSupportedProviderId(vendorId)) {
    throw pickerError('picker_confirmation_failed', { reason: 'unsupported_vendor', vendorId });
  }
  const snapshot = Object.freeze({
    vendorId,
    tabId: tabId ?? null,
    url: String(url || ''),
    discoveredAt: String(discoveredAt),
    current: Object.freeze({
      model: current?.model ?? null,
      effort: current?.effort ?? null,
      sliderIndex: Number.isSafeInteger(current?.sliderIndex) ? current.sliderIndex : null,
      surface: current?.surface === 'chat' || current?.surface === 'work' ? current.surface : null,
      fast: typeof current?.fast === 'boolean' ? current.fast : null,
      rawLabel: current?.rawLabel ? String(current.rawLabel) : null,
      slug: current?.slug ? String(current.slug) : null
    }),
    models: Object.freeze((Array.isArray(models) ? models : []).map((m) => Object.freeze({
      optionId: String(m.optionId || normalizeOptionLabel(m.label || '')),
      label: normalizeOptionLabel(m.label || ''),
      sublabel: m.sublabel ? String(m.sublabel).trim() : null,
      group: ['primary', 'older', 'more'].includes(m.group) ? m.group : 'primary',
      selected: Boolean(m.selected),
      disabled: Boolean(m.disabled),
      impliedSurface: normalizeImpliedSurface(m.impliedSurface),
      supportsFast: normalizeTriState(m.supportsFast),
      compatibleEfforts: Array.isArray(m.compatibleEfforts)
        ? Object.freeze(m.compatibleEfforts.map((e) => Object.freeze({ ...e })))
        : 'unknown'
    }))),
    efforts: Object.freeze((Array.isArray(efforts) ? efforts : []).map((e) => Object.freeze({
      optionId: String(e.optionId || normalizeOptionLabel(e.label || '')),
      label: normalizeOptionLabel(e.label || ''),
      // False when the page did not name this level, so its label is a placeholder.
      named: e.named !== false,
      sliderIndex: Number.isSafeInteger(e.sliderIndex) ? e.sliderIndex : null,
      modelLabel: e.modelLabel ? normalizeOptionLabel(e.modelLabel) : null,
      impliedSurface: normalizeImpliedSurface(e.impliedSurface),
      supportsFast: normalizeTriState(e.supportsFast),
      selected: Boolean(e.selected),
      disabled: Boolean(e.disabled)
    }))),
    // Present only when the page gives evidence of a limit. Its absence does
    // not say the account has none.
    ...(accountLimited ? { accountLimited: true } : {}),
    // The dates the page gives for the limit's end, as it writes them.
    ...(accountLimited && accountLimitedUntil.length ? { accountLimitedUntil: Object.freeze(accountLimitedUntil.map(String)) } : {}),
    surfaces: Object.freeze((Array.isArray(surfaces) ? surfaces : []).map((s) => Object.freeze({
      id: s.id === 'work' ? 'work' : 'chat',
      label: String(s.label || (s.id === 'work' ? 'Work' : 'Chat')),
      active: Boolean(s.active),
      supported: Boolean(s.supported)
    }))),
    tools: Object.freeze((Array.isArray(tools) ? tools : []).map((t) => Object.freeze({
      id: String(t.id || ''),
      label: String(t.label || ''),
      supported: Boolean(t.supported),
      active: Boolean(t.active)
    })))
  });
  assertNoForbiddenSecrets(snapshot, { field: 'providerOptionsSnapshot' });
  return snapshot;
}
