export const CHATGPT_MODE_INTENT_META = Object.freeze({
  'extended-pro': Object.freeze({
    label: 'Pro',
    pattern: '\\bextended\\s*pro\\b|\\bpro\\s*extended\\b|^\\d{0,3}\\s*pro\\b(?!\\s+(?:standard|plan|consumes|thinks)\\b)|^(?:select\\s+chatgpt\\s+model\\s+)?\\d+(?:\\.\\d+)?\\s+(?:astra|sol|terra|luna)\\s+pro\\b(?!\\s+(?:standard|plan|consumes|thinks)\\b)'
  }),
  thinking: Object.freeze({
    label: 'Medium',
    pattern: '\\bthinking\\b|\\breasoning\\b|\\bmedium\\b'
  }),
  instant: Object.freeze({
    label: 'Instant',
    pattern: '\\binstant\\b|\\bfast\\b'
  })
});

export const CHATGPT_MODE_INTENT_ENTRIES = Object.freeze(
  Object.entries(CHATGPT_MODE_INTENT_META).map(([intent, item]) =>
    Object.freeze({ intent, pattern: item.pattern })
  )
);

export const CHATGPT_ANY_MODE_PATTERN = CHATGPT_MODE_INTENT_ENTRIES.map((item) => item.pattern).join('|');

export const CHATGPT_MODEL_INTENT_META = Object.freeze({
  'gpt-5.5-pro': Object.freeze({
    label: 'GPT-5.5 Pro',
    pattern: '\\bgpt\\s*[- ]?5\\.5\\b|\\b5\\.5\\s*(?:pro)?\\b'
  }),
  'gpt-5.4-pro': Object.freeze({
    label: 'GPT-5.4 Pro',
    pattern: '\\bgpt\\s*[- ]?5\\.4\\b|\\b5\\.4\\s*(?:pro)?\\b|\\blegacy\\s+pro\\b'
  })
});

export const CHATGPT_MODEL_INTENT_ENTRIES = Object.freeze(
  Object.entries(CHATGPT_MODEL_INTENT_META).map(([intent, item]) =>
    Object.freeze({ intent, pattern: item.pattern })
  )
);

export const CHATGPT_ANY_MODEL_PATTERN = CHATGPT_MODEL_INTENT_ENTRIES.map((item) => item.pattern).join('|');

export function normalizeUiText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

export function isBlockedUiLabel(label) {
  const text = normalizeUiText(label);
  return (
    /\bfeedback\b|click to remove|remove attached|remove file|\battachment\b|\buploaded\b|\btry again\b|\bretry\b|\bregenerate\b/.test(text) ||
    /project-modal-trigger|open project icon|open conversation options|selected icon|icon color|\blight mode\b|\bdark mode\b/.test(text) ||
    // The page header's "Switch mode, current mode: ChatGPT" chooses between
    // ChatGPT and Codex (live 2026-12-14), never a reasoning level or a model.
    // The 6.3 Astra menu's "Fast / Increased usage" checkbox toggles speed, not
    // the Instant chat model (live 2026-12-16).
    /\bswitch mode, current mode\b|\bincreased usage\b/.test(text)
  );
}

export function normalizeModeIntentToken(value) {
  const raw = String(value || '').trim().toLowerCase();
  const normalized = raw.replace(/[^a-z0-9]+/g, '');
  if (normalized === 'extendedpro' || normalized === 'pro' || normalized === 'extended') return 'extended-pro';
  if (normalized === 'thinking' || normalized === 'reasoning') return 'thinking';
  if (normalized === 'instant' || normalized === 'fast') return 'instant';
  return null;
}

// "Select ChatGPT model" and "Select ChatGPT model thinking effort" name the
// mode control itself, and the selected model/level follows them
// ("Select ChatGPT model 6.3 Astra Pro", "...thinking effortPro"), so those
// control phrases are removed before a label is read as a mode.
export function modeIntentForLabel(label) {
  const text = normalizeUiText(label)
    .replace(/\bselect\s+chatgpt\s+model\b/g, ' ')
    .replace(/\bthinking\s*effort/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text || text.length > 180 || isBlockedUiLabel(text)) return null;
  if (/\bthinking\b|\breasoning\b|\bmedium\b/.test(text)) return 'thinking';
  if (/\binstant\b|\bfast\b/.test(text)) return 'instant';
  if (/\bextended\s*pro\b|\bpro\s*extended\b|^\d{0,3}\s*pro\b(?!\s+(?:standard|plan|consumes|thinks)\b)|^\d+(?:\.\d+)?\s+(?:astra|sol|terra|luna)\s+pro\b(?!\s+(?:standard|plan|consumes|thinks)\b)/.test(text)) return 'extended-pro';
  return null;
}

export function modeIntentLabelLooksUsable(label, targetIntent) {
  const text = normalizeUiText(label)
    .replace(/\bselect\s+chatgpt\s+model\b/g, ' ')
    .replace(/\bthinking\s*effort/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const target = normalizeModeIntentToken(targetIntent);
  if (!text || !target || text.length > 180 || isBlockedUiLabel(text)) return false;
  if (target === 'extended-pro') return /\bextended\s*pro\b|\bpro\s*extended\b|^\d{0,3}\s*pro\b(?!\s+(?:standard|plan|consumes|thinks)\b)|^\d+(?:\.\d+)?\s+(?:astra|sol|terra|luna)\s+pro\b(?!\s+(?:standard|plan|consumes|thinks)\b)/.test(text);
  if (target === 'thinking') return /\bthinking\b|\breasoning\b|\bmedium\b/.test(text);
  if (target === 'instant') return /\binstant\b|\bfast\b/.test(text);
  return false;
}

export function modeOptionLooksSelected({ ariaChecked, ariaSelected, ariaPressed, ariaCurrent, dataState } = {}) {
  const truthy = (value) => String(value ?? '').trim().toLowerCase() === 'true';
  const current = String(ariaCurrent ?? '').trim().toLowerCase();
  const state = String(dataState ?? '').trim().toLowerCase();
  return (
    truthy(ariaChecked) ||
    truthy(ariaSelected) ||
    truthy(ariaPressed) ||
    (current.length > 0 && current !== 'false') ||
    state === 'checked' ||
    state === 'active' ||
    state === 'on'
  );
}

// A power slider is read only on a zero-based integer scale with room for
// Instant, Medium and Pro as three different levels.
export function modePowerScaleLooksSupported({ min, max, current } = {}) {
  return (
    Number.isInteger(min) &&
    min === 0 &&
    Number.isInteger(max) &&
    max >= 2 &&
    Number.isInteger(current) &&
    current >= min &&
    current <= max
  );
}

// The level a mode intent moves the slider to when the selected level does not
// already carry the intent's name. ChatGPT's slider has run from Instant at its
// lowest level to Pro at its highest with Medium second: five levels on
// 2026-12-13, and six on 2026-12-14, when one slider spans two models (6.2 Sol
// Instant, Medium, High; 6.3 Astra Light, Medium, Pro). A level is confirmed
// by its name (modePowerLevelFromStatus), not by this position. The scale is
// one modePowerScaleLooksSupported accepts, so its lowest level is 0.
export function modePowerTargetIndex({ intent, max } = {}) {
  const target = normalizeModeIntentToken(intent);
  if (target === 'instant') return 0;
  if (target === 'thinking') return 1;
  if (target === 'extended-pro' && Number.isInteger(max)) return max;
  return null;
}

// The slider's status line, "Pro, 6 of 6. Consumes usage faster" (live
// 2026-12-14): the level's name, its place counted from 1, and the number of
// levels. Null for any other text.
export function modePowerLevelFromStatus(text) {
  const match = /^\s*([^,]{1,40}),\s*(\d{1,2})\s+of\s+(\d{1,2})\b/i.exec(String(text || ''));
  if (!match) return null;
  return { label: match[1].trim(), position: Number(match[2]), count: Number(match[3]) };
}

export function parseModePowerInteger(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!/^-?\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

// The element a click on the power slider is aimed along. ChatGPT's current
// thumb (role=slider, live 2026-12-13) carries data-orientation itself, so a
// closest() lookup from the thumb returns the 28px thumb, and a click aimed
// along it lands on the thumb. The Power row holding the thumb spans the rail;
// its marks, one per level, are evenly spaced, inset about half a thumb at
// each end.
// A generic slider with no Power row around it keeps the nearest horizontal
// element above its thumb.
export function modePowerTrack(thumb, powerControl) {
  if (powerControl?.contains?.(thumb)) return powerControl;
  return thumb.parentElement?.closest?.('[data-orientation="horizontal"]') || thumb.parentElement || null;
}

export function modelIntentPatternMatchesLabel(label, intent) {
  const text = normalizeUiText(label);
  const meta = CHATGPT_MODEL_INTENT_META[String(intent || '').trim().toLowerCase()];
  if (!text || !meta || text.length > 180 || isBlockedUiLabel(text)) return false;
  return new RegExp(meta.pattern, 'i').test(text);
}

export function modelIntentForLabel(label, modelEntries = CHATGPT_MODEL_INTENT_ENTRIES) {
  const text = normalizeUiText(label);
  if (!text || text.length > 180 || isBlockedUiLabel(text)) return null;
  for (const item of modelEntries || []) {
    const re = item?.re || new RegExp(item?.pattern || '$.^', 'i');
    if (re.test(text)) return item.intent;
  }
  return null;
}

function normalizeLegacyModelIntentToken(value) {
  const normalized = String(value || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (['gpt55pro', 'gpt55', '55pro', '55', 'gpt5dot5pro', 'gpt5dot5'].includes(normalized)) return 'gpt-5.5-pro';
  if (['gpt54pro', 'gpt54', '54pro', '54', 'gpt5dot4pro', 'gpt5dot4', 'legacypro', 'legacy'].includes(normalized)) return 'gpt-5.4-pro';
  return null;
}

export function modelIntentLabelLooksUsable(label, targetIntent) {
  const target = normalizeLegacyModelIntentToken(targetIntent);
  return modelIntentPatternMatchesLabel(label, target);
}

export function modelOptionLabelLooksSelected(label) {
  const text = normalizeUiText(label);
  return /^[•●✓✔]\s+/.test(text);
}

export function isModeOnlyModelPickerState({ menuText = '', optionHints = [] } = {}) {
  const text = normalizeUiText([
    menuText,
    ...(Array.isArray(optionHints) ? optionHints : [])
  ].join(' '));
  if (!text) return false;
  const hasModeChoices = /\blatest\b/.test(text) && /\binstant\b/.test(text) && /\bthinking\b/.test(text) && /\bpro\b/.test(text);
  const hasGenerationChoices = new RegExp(CHATGPT_ANY_MODEL_PATTERN, 'i').test(text);
  return hasModeChoices && !hasGenerationChoices;
}

export function isModelGenerationPickerState({ menuText = '', optionHints = [] } = {}) {
  const text = normalizeUiText([
    menuText,
    ...(Array.isArray(optionHints) ? optionHints : [])
  ].join(' '));
  if (!text) return false;
  if (new RegExp(CHATGPT_ANY_MODEL_PATTERN, 'i').test(text)) return true;
  return /\bintelligence\b/.test(text) && /\bmodel\b/.test(text) && /\b5\.[345]\b/.test(text);
}

export function modelPickerControlText(descriptor = {}) {
  return normalizeUiText(
    [
      descriptor.label || '',
      descriptor.dataTestId || '',
      descriptor.aria || '',
      descriptor.title || ''
    ].join(' ')
  );
}

export function descriptorText(descriptor = {}) {
  return normalizeUiText(descriptor.text || modelPickerControlText(descriptor));
}

export function isHighConfidenceModeControlDescriptor(descriptor = {}) {
  const text = descriptorText(descriptor);
  const navTarget = normalizeUiText(descriptor.composerNavigationTarget);
  return (
    navTarget === 'reasoning' ||
    /model-switcher|model selector|model-selector|model_picker|model-picker|mode selector|mode-selector|select chatgpt model/.test(text)
  );
}

export function isHighConfidenceModelControlDescriptor(descriptor = {}) {
  const text = descriptorText(descriptor);
  const navTarget = normalizeUiText(descriptor.composerNavigationTarget);
  const isButtonLike = !!descriptor.isButtonLike;
  return (
    navTarget === 'reasoning' ||
    /model-switcher|model selector|model-selector|model_picker|model-picker|model switch|switch model|choose model|current model|select chatgpt model/.test(text) ||
    (isButtonLike && /\bgpt\s*[- ]?5\.[45]\b/.test(text))
  );
}

export function isProjectOptionsControlDescriptor(descriptor = {}) {
  const text = descriptorText(descriptor);
  return !!descriptor.isButtonLike && /\bopen\s+project\s+options\b|\bproject\s+options\b/.test(text);
}

export function isProjectModelModeControlDescriptor(descriptor = {}) {
  const text = descriptorText(descriptor);
  if (!descriptor.isButtonLike) return false;
  if (isBlockedUiLabel(text) || /\bprofile\b|accounts-profile|\bshare\b|\brename\b|\bdelete\b/.test(text)) return false;
  return /\bextended\s+pro\b/.test(text);
}

export function scoreModeTriggerCandidate(candidate = {}) {
  const label = normalizeUiText(candidate.label);
  if (!label || isBlockedUiLabel(label)) return -1;
  const intent = candidate.intent || modeIntentForLabel(label);
  const targetIntent = normalizeModeIntentToken(candidate.targetIntent);
  const area = Math.max(0, Number(candidate.area) || 0);
  const width = Math.max(0, Number(candidate.width) || 0);
  const height = Math.max(0, Number(candidate.height) || 0);
  const y = Number.isFinite(Number(candidate.y)) ? Number(candidate.y) : 0;
  const anyModeMatches =
    !!candidate.anyModeMatches || (label ? new RegExp(CHATGPT_ANY_MODE_PATTERN, 'i').test(label) : false);
  const targetMatches =
    !!candidate.targetMatches || (targetIntent ? modeIntentLabelLooksUsable(label, targetIntent) : false);
  const modeKeyword =
    !!candidate.modeKeyword || /\bmode\b|\bmodel\b|\breason\b|\bthink\b/.test(label);
  const currentIntelligenceTier = /^(?:light|high|extra high)(?:\s+(?:light|high|extra high))*$/.test(label);
  const boostsFromComposer = !intent || intent === targetIntent;

  let score = -1;
  if (intent) {
    score = intent === targetIntent ? 180 : candidate.active ? 70 : 40;
  } else if (/model selector|model-switcher-dropdown-button|select chatgpt model/.test(label)) {
    score = 170;
  } else if (candidate.highConfidence && anyModeMatches) {
    score = targetMatches ? 175 : 145;
  } else if (modeKeyword) {
    score = 120;
  } else if (
    currentIntelligenceTier &&
    candidate.modeRegion &&
    (candidate.inComposer || Math.max(0, Number(candidate.promptProximityBoost) || 0) >= 80)
  ) {
    // Current ChatGPT intelligence tiers can leave the picker parked on High
    // or Extra High. They are valid compact triggers, but neither confirms one
    // of Agentify's supported target intents by itself.
    score = 80;
  }

  if (score >= 0 && candidate.hasDataTestId) score += 10;
  if (score >= 0 && boostsFromComposer && candidate.inComposer) score += 90;
  if (score >= 0 && boostsFromComposer) score += Math.max(0, Number(candidate.promptProximityBoost) || 0);
  if (score >= 0 && area > 25_000) score -= 80;
  else if (score >= 0 && area > 12_000) score -= 35;
  if (score >= 0 && width > 240) score -= 30;
  if (score >= 0 && height > 72) score -= 20;
  if (score >= 0 && y < 80) score -= 40;
  if (score >= 0 && !candidate.modeRegion && !candidate.highConfidence) score = -1;
  return score;
}

export function scoreModeOptionCandidate(candidate = {}) {
  const label = normalizeUiText(candidate.label);
  const intent = candidate.intent || modeIntentForLabel(label);
  const targetIntent = normalizeModeIntentToken(candidate.targetIntent);
  const area = Math.max(0, Number(candidate.area) || 0);
  const width = Math.max(0, Number(candidate.width) || 0);
  const height = Math.max(0, Number(candidate.height) || 0);
  let score = -1;

  if (intent === targetIntent) score = 240;
  if (score >= 0 && candidate.optionInsideMenu) score += 20;
  if (score >= 0 && candidate.ariaChecked) score += 10;
  if (score >= 0 && candidate.active) score -= 5;
  if (score >= 0 && area > 80_000) score -= 120;
  else if (score >= 0 && area > 20_000) score -= 30;
  if (score >= 0 && height > 120) score -= 80;
  if (score >= 0 && width > 600) score -= 60;
  if (score >= 0 && label.length > 180) score -= 120;
  return score;
}

export function modeTriggerConfirmsActive(candidate = {}) {
  const label = normalizeUiText(candidate.label);
  const intent = candidate.intent || modeIntentForLabel(label);
  const targetIntent = normalizeModeIntentToken(candidate.targetIntent);
  if (!intent || intent !== targetIntent) return false;
  if (candidate.active) return true;
  if (candidate.menuOpen) return false;
  if (!candidate.modeRegion) return false;
  return (
    !!candidate.highConfidence ||
    !!candidate.inComposer ||
    Math.max(0, Number(candidate.promptProximityBoost) || 0) >= 80
  );
}

export function scoreModelTriggerCandidate(candidate = {}) {
  const label = normalizeUiText(candidate.label);
  if (!label || isBlockedUiLabel(label)) return -1;
  const intent = candidate.intent || modelIntentForLabel(label);
  const targetIntent = String(candidate.targetIntent || '').trim().toLowerCase();
  const area = Math.max(0, Number(candidate.area) || 0);
  const width = Math.max(0, Number(candidate.width) || 0);
  const height = Math.max(0, Number(candidate.height) || 0);
  const anyModelMatches =
    !!candidate.anyModelMatches || (label ? new RegExp(CHATGPT_ANY_MODEL_PATTERN, 'i').test(label) : false);
  const targetMatches =
    !!candidate.targetMatches || (targetIntent ? modelIntentPatternMatchesLabel(label, targetIntent) : false);
  const modelKeyword =
    !!candidate.modelKeyword || /\bmodel\b|\bgpt\b|\b5\.[45]\b/.test(label);

  let score = -1;
  if (intent === targetIntent && candidate.highConfidence) {
    score = 220;
  } else if (candidate.highConfidence) {
    score = 180;
  } else if (intent === targetIntent && candidate.modelRegion) {
    score = 170;
  } else if (anyModelMatches && candidate.modelRegion) {
    score = targetMatches ? 165 : 120;
  } else if (modelKeyword && candidate.modelRegion) {
    score = 115;
  }

  if (score >= 0 && candidate.hasDataTestId) score += 10;
  if (score >= 0 && candidate.inComposer) score += 25;
  if (score >= 0 && area > 40_000) score -= 80;
  else if (score >= 0 && area > 18_000) score -= 35;
  if (score >= 0 && width > 320) score -= 30;
  if (score >= 0 && height > 90) score -= 25;
  if (
    score >= 0 &&
    !candidate.modelRegion &&
    !candidate.highConfidence &&
    !candidate.projectOptions
  ) {
    score = -1;
  }
  return score;
}

export function scoreModelOptionCandidate(candidate = {}) {
  const label = normalizeUiText(candidate.label);
  const intent = candidate.intent || modelIntentForLabel(label);
  const targetIntent = String(candidate.targetIntent || '').trim().toLowerCase();
  const area = Math.max(0, Number(candidate.area) || 0);
  const width = Math.max(0, Number(candidate.width) || 0);
  const height = Math.max(0, Number(candidate.height) || 0);
  let score = -1;

  if (intent === targetIntent) score = 260;
  if (score >= 0 && candidate.optionInsideMenu) score += 20;
  if (score >= 0 && candidate.ariaChecked) score += 10;
  if (score >= 0 && candidate.active) score -= 5;
  if (score >= 0 && area > 100_000) score -= 120;
  else if (score >= 0 && area > 30_000) score -= 30;
  if (score >= 0 && height > 140) score -= 80;
  if (score >= 0 && width > 720) score -= 60;
  if (score >= 0 && label.length > 180) score -= 120;
  return score;
}

export function scoreModelConfigureCandidate(candidate = {}) {
  const label = normalizeUiText(candidate.label);
  const area = Math.max(0, Number(candidate.area) || 0);
  const width = Math.max(0, Number(candidate.width) || 0);
  const height = Math.max(0, Number(candidate.height) || 0);
  if (!label || isBlockedUiLabel(label) || !/\bconfigure\b/.test(label)) return -1;
  if (/\blatest\b/.test(label) && /\binstant\b/.test(label) && /\bthinking\b/.test(label) && /\bpro\b/.test(label)) return -1;
  if (!candidate.optionInsideMenu && !candidate.highConfidenceConfigure) return -1;
  if (candidate.highConfidenceConfigure) {
    const exactConfigure = /^configure(?:\.{3}|…)?$/.test(label);
    return (exactConfigure ? 320 : 240) + (candidate.isButtonLike ? 20 : 0) + (candidate.optionInsideMenu ? 20 : 0);
  }

  let score = 180;
  if (candidate.isButtonLike) score += 20;
  if (area > 80_000) score -= 120;
  else if (area > 30_000) score -= 30;
  if (height > 140) score -= 80;
  if (width > 720) score -= 60;
  if (label.length > 180) score -= 120;
  return score >= 0 ? score : -1;
}

export function scoreModelLegacyModelsCandidate(candidate = {}) {
  const label = normalizeUiText(candidate.label);
  const area = Math.max(0, Number(candidate.area) || 0);
  const width = Math.max(0, Number(candidate.width) || 0);
  const height = Math.max(0, Number(candidate.height) || 0);
  const ariaExpanded = String(candidate.ariaExpanded || '').trim().toLowerCase();
  if (!label || isBlockedUiLabel(label)) return -1;
  if (!/\blegacy\b.*\bmodels?\b|\bmodels?\b.*\blegacy\b/.test(label)) return -1;
  if (!candidate.optionInsideMenu || !candidate.isButtonLike) return -1;
  if (candidate.active || ariaExpanded === 'true') return -1;

  let score = 210;
  if (area > 80_000) score -= 120;
  else if (area > 30_000) score -= 30;
  if (height > 140) score -= 80;
  if (width > 720) score -= 60;
  if (label.length > 180) score -= 120;
  return score >= 0 ? score : -1;
}

export function scoreModelVersionDropdownCandidate(candidate = {}) {
  const label = normalizeUiText(candidate.label);
  const area = Math.max(0, Number(candidate.area) || 0);
  const width = Math.max(0, Number(candidate.width) || 0);
  const height = Math.max(0, Number(candidate.height) || 0);
  const ariaExpanded = String(candidate.ariaExpanded || '').trim().toLowerCase();
  const exactVersionLabel = /^(?:latest|5\.[245]|o3)$/.test(label);
  if (!label || isBlockedUiLabel(label)) return -1;
  if (!candidate.optionInsideMenu) return -1;
  if (!candidate.isButtonLike && !exactVersionLabel) return -1;
  if (candidate.active || ariaExpanded === 'true') return -1;
  if (/\binstant\b|\bthinking\b|\bpro\b|\bconfigure\b/.test(label)) return -1;
  if (exactVersionLabel) {
    return 300 - (area > 30_000 ? 40 : 0) - (height > 100 ? 40 : 0);
  }
  if (/\blatest\b/.test(label) && !/\b5\.[245]\b|\bo3\b/.test(label)) {
    return 260 - (area > 30_000 ? 40 : 0) - (height > 100 ? 40 : 0);
  }
  if (/^model\s+latest\b/.test(label)) {
    return 220 - (area > 30_000 ? 40 : 0) - (height > 100 ? 40 : 0);
  }
  if (/^5\.[245]\b|\bo3\b/.test(label)) {
    return 200 - (area > 30_000 ? 40 : 0) - (height > 100 ? 40 : 0);
  }
  if (width > 720 || label.length > 180) return -1;
  return -1;
}

export function shouldTrackPendingModelTrigger(snap = {}) {
  return snap?.action === 'pointer_trigger' && !!snap.signature && !snap.menuOpen;
}

export function shouldTrackPendingModeTrigger(snap = {}) {
  return snap?.action === 'pointer_trigger' && !!snap.signature;
}

export const CHATGPT_MODE_PICKER_PRIMITIVES_JS = String.raw`
  const modePickerPrimitives = (() => {
    const CHATGPT_MODE_INTENT_META = ${JSON.stringify(CHATGPT_MODE_INTENT_META)};
    const CHATGPT_MODE_INTENT_ENTRIES = ${JSON.stringify(CHATGPT_MODE_INTENT_ENTRIES)};
    const CHATGPT_ANY_MODE_PATTERN = ${JSON.stringify(CHATGPT_ANY_MODE_PATTERN)};
    ${normalizeUiText.toString()}
    ${isBlockedUiLabel.toString()}
    ${normalizeModeIntentToken.toString()}
    ${modeIntentForLabel.toString()}
    ${modeIntentLabelLooksUsable.toString()}
    ${modeOptionLooksSelected.toString()}
    ${parseModePowerInteger.toString()}
    ${modePowerScaleLooksSupported.toString()}
    ${modePowerTrack.toString()}
    ${modePowerTargetIndex.toString()}
    ${modePowerLevelFromStatus.toString()}
    ${modelPickerControlText.toString()}
    ${descriptorText.toString()}
    ${isHighConfidenceModeControlDescriptor.toString()}
    ${scoreModeTriggerCandidate.toString()}
    ${scoreModeOptionCandidate.toString()}
    ${modeTriggerConfirmsActive.toString()}
    return {
      modeIntentForLabel,
      modeOptionLooksSelected,
      parseModePowerInteger,
      modePowerScaleLooksSupported,
      modePowerTrack,
      modePowerTargetIndex,
      modePowerLevelFromStatus,
      modePickerControlText: modelPickerControlText,
      isHighConfidenceModeControlDescriptor,
      scoreModeTriggerCandidate,
      scoreModeOptionCandidate,
      modeTriggerConfirmsActive
    };
  })();
`;

export const CHATGPT_MODEL_PICKER_PRIMITIVES_JS = String.raw`
  const modelPickerPrimitives = (() => {
    const CHATGPT_MODEL_INTENT_META = ${JSON.stringify(CHATGPT_MODEL_INTENT_META)};
    const CHATGPT_MODEL_INTENT_ENTRIES = ${JSON.stringify(CHATGPT_MODEL_INTENT_ENTRIES)};
    const CHATGPT_ANY_MODEL_PATTERN = ${JSON.stringify(CHATGPT_ANY_MODEL_PATTERN)};
    ${normalizeUiText.toString()}
    ${isBlockedUiLabel.toString()}
    ${modelIntentPatternMatchesLabel.toString()}
    ${modelIntentForLabel.toString()}
    ${modelOptionLabelLooksSelected.toString()}
    ${isModeOnlyModelPickerState.toString()}
    ${isModelGenerationPickerState.toString()}
    ${modelPickerControlText.toString()}
    ${descriptorText.toString()}
    ${isHighConfidenceModelControlDescriptor.toString()}
    ${isProjectOptionsControlDescriptor.toString()}
    ${isProjectModelModeControlDescriptor.toString()}
    ${scoreModelTriggerCandidate.toString()}
    ${scoreModelOptionCandidate.toString()}
    ${scoreModelConfigureCandidate.toString()}
    ${scoreModelLegacyModelsCandidate.toString()}
    ${scoreModelVersionDropdownCandidate.toString()}
    return {
      modelIntentForLabel,
      modelOptionLabelLooksSelected,
      isModeOnlyModelPickerState,
      isModelGenerationPickerState,
      modelPickerControlText,
      isHighConfidenceModelControlDescriptor,
      isProjectOptionsControlDescriptor,
      isProjectModelModeControlDescriptor,
      scoreModelTriggerCandidate,
      scoreModelOptionCandidate,
      scoreModelConfigureCandidate,
      scoreModelLegacyModelsCandidate,
      scoreModelVersionDropdownCandidate
    };
  })();
`;
