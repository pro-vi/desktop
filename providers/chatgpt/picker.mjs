import { pageScript } from '../../page-script.mjs';
import {
  isChatGptModeIntentOptOut,
  normalizeChatGptModeIntent
} from '../../chatgpt-mode-intent.mjs';
import {
  createAxisVerification,
  createPickerVerification,
  createProviderOptionsSnapshot,
  mergeResolvedLegacyAliases,
  normalizeOptionLabel,
  pickerError
} from '../../picker-contract.mjs';
import { modeIntentForResponseModeEvidence } from './response-metadata.mjs';

export const CHATGPT_POWER_SLIDER_STEPS = Object.freeze([
  Object.freeze({ sliderIndex: 0, optionId: 'step-0', label: 'Instant', modelLabel: '6.2 Sol', effortToken: 'instant', impliedSurface: 'chat', supportsFast: false }),
  Object.freeze({ sliderIndex: 1, optionId: 'step-1', label: 'Medium', modelLabel: '6.2 Sol', effortToken: 'medium', impliedSurface: 'work', supportsFast: false }),
  Object.freeze({ sliderIndex: 2, optionId: 'step-2', label: 'High', modelLabel: '6.2 Sol', effortToken: 'high', impliedSurface: 'work', supportsFast: false }),
  Object.freeze({ sliderIndex: 3, optionId: 'step-3', label: 'Light', modelLabel: '6.3 Astra', effortToken: 'light', impliedSurface: 'work', supportsFast: true }),
  Object.freeze({ sliderIndex: 4, optionId: 'step-4', label: 'Medium', modelLabel: '6.3 Astra', effortToken: 'medium', impliedSurface: 'work', supportsFast: true }),
  Object.freeze({ sliderIndex: 5, optionId: 'step-5', label: 'Pro', modelLabel: '6.3 Astra', effortToken: 'pro', impliedSurface: 'work', supportsFast: true })
]);

function clipText(value, max = 240) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 3))}...`;
}

function normToken(value) {
  return normalizeOptionLabel(value).toLowerCase().replace(/[^a-z0-9.]+/g, ' ').trim();
}

export function isChatGptWorkOnlyModelLabel(label) {
  const norm = normCompact(label);
  if (!norm) return false;
  return norm.includes('63astra') || norm.includes('astra') || norm.endsWith('wm');
}

function normCompact(value) {
  return normalizeOptionLabel(value).toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function modelMatchesQuery(optionLabel, requestedModel) {
  const opt = normCompact(optionLabel);
  const req = normCompact(requestedModel);
  if (!opt || !req) return false;
  if (opt === req) return true;
  // Allow matching "6.3 Astra" against "GPT-6.3 Astra" and vice versa.
  const optNoGpt = opt.replace(/^gpt/, '');
  const reqNoGpt = req.replace(/^gpt/, '');
  return optNoGpt === reqNoGpt || opt.includes(req) || (reqNoGpt.length >= 4 && optNoGpt === reqNoGpt);
}

function effortMatchesStep(step, requestedEffort) {
  if (typeof requestedEffort === 'number') return step.sliderIndex === requestedEffort;
  const req = normToken(requestedEffort);
  if (!req) return false;
  if (req === 'extended pro' || req === 'extended-pro') return normToken(step.label) === 'pro';
  if (req === 'reasoning') return normToken(step.label) === 'medium';
  return normToken(step.label) === req;
}

function inferImpliedSurface(label, explicit = null) {
  if (explicit === 'chat' || explicit === 'work') return explicit;
  const norm = normCompact(label);
  if (norm === 'default') return 'unknown';
  if (
    norm.includes('63astra') ||
    norm.includes('62astra') ||
    norm.includes('astra') ||
    norm.includes('61terra') ||
    norm.includes('6luna') ||
    norm.includes('work')
  ) {
    return 'work';
  }
  return 'unknown';
}

function inferSupportsFast(label, explicit = null) {
  if (typeof explicit === 'boolean') return explicit;
  const norm = normCompact(label);
  if (norm.includes('63astra') || norm.includes('astra')) return true;
  if (norm.includes('62sol') || norm.includes('52') || norm.includes('54') || norm.includes('55')) return false;
  return 'unknown';
}

// Resolves ChatGPT legacy modeIntent aliases (`extended-pro`, `thinking`,
// `instant`) into multi-axis picker fields and rejects contradictions with
// caller-pinned model, effort, or surface axes before browser dispatch.
export function resolveLegacyAliases(intent) {
  if (!intent || typeof intent !== 'object') return null;
  const rawMode = typeof intent.legacyModeIntent === 'string' && intent.legacyModeIntent.trim()
    ? intent.legacyModeIntent.trim().toLowerCase()
    : typeof intent.modeIntent === 'string' && intent.modeIntent.trim()
      ? intent.modeIntent.trim().toLowerCase()
      : null;
  if (rawMode === null || isChatGptModeIntentOptOut(rawMode)) return null;

  const canonicalMode = normalizeChatGptModeIntent(rawMode, { fallback: null });
  if (!canonicalMode) {
    throw pickerError('mode_intent_unsupported', {
      vendorId: 'chatgpt',
      modeIntent: rawMode,
      supported: ['extended-pro', 'thinking', 'instant', 'none']
    });
  }

  const pinnedModel = typeof intent.model === 'string' && intent.model.trim()
    ? intent.model.trim()
    : typeof intent.modelIntent === 'string' && intent.modelIntent.trim()
      ? intent.modelIntent.trim()
      : null;
  const pinnedEffort = intent.effort !== undefined ? intent.effort : null;
  const pinnedSurface = typeof intent.surface === 'string' && intent.surface.trim()
    ? intent.surface.trim().toLowerCase()
    : null;

  const effortMatchesToken = (value, ...tokens) => {
    if (value === null || value === undefined) return false;
    if (typeof value === 'number') return tokens.includes(value);
    const norm = normToken(value);
    return tokens.some((token) => typeof token === 'string' && norm === token);
  };

  if (canonicalMode === 'extended-pro') {
    if (pinnedEffort !== null && !effortMatchesToken(pinnedEffort, 5, 'pro', 'extended pro')) {
      throw pickerError('picker_intent_conflict', {
        axis: 'effort',
        reason: 'legacy_mode_conflicts_with_axis',
        requested: pinnedEffort,
        legacyModeIntent: rawMode
      });
    }
    if (pinnedSurface !== null && pinnedSurface !== 'work') {
      throw pickerError('picker_intent_conflict', {
        axis: 'surface',
        reason: 'legacy_mode_conflicts_with_axis',
        requested: pinnedSurface,
        legacyModeIntent: rawMode
      });
    }
    if (pinnedModel !== null && normCompact(pinnedModel).includes('62sol')) {
      throw pickerError('picker_intent_conflict', {
        axis: 'model',
        reason: 'legacy_mode_conflicts_with_axis',
        requested: pinnedModel,
        legacyModeIntent: rawMode
      });
    }
    return {
      effort: pinnedEffort !== null ? pinnedEffort : 'pro',
      surface: 'work'
    };
  }

  if (canonicalMode === 'instant') {
    if (pinnedEffort !== null && !effortMatchesToken(pinnedEffort, 0, 'instant')) {
      throw pickerError('picker_intent_conflict', {
        axis: 'effort',
        reason: 'legacy_mode_conflicts_with_axis',
        requested: pinnedEffort,
        legacyModeIntent: rawMode
      });
    }
    if (pinnedSurface !== null && pinnedSurface !== 'chat') {
      throw pickerError('picker_intent_conflict', {
        axis: 'surface',
        reason: 'legacy_mode_conflicts_with_axis',
        requested: pinnedSurface,
        legacyModeIntent: rawMode
      });
    }
    if (pinnedModel !== null && inferImpliedSurface(pinnedModel) === 'work') {
      throw pickerError('picker_intent_conflict', {
        axis: 'model',
        reason: 'legacy_mode_conflicts_with_axis',
        requested: pinnedModel,
        legacyModeIntent: rawMode
      });
    }
    return {
      effort: pinnedEffort !== null ? pinnedEffort : 0,
      surface: 'chat'
    };
  }

  // canonicalMode === 'thinking'
  if (
    pinnedEffort !== null &&
    (effortMatchesToken(pinnedEffort, 0, 'instant') || effortMatchesToken(pinnedEffort, 5, 'pro', 'extended pro'))
  ) {
    throw pickerError('picker_intent_conflict', {
      axis: 'effort',
      reason: 'legacy_mode_conflicts_with_axis',
      requested: pinnedEffort,
      legacyModeIntent: rawMode
    });
  }
  if (pinnedSurface !== null && pinnedSurface !== 'work') {
    throw pickerError('picker_intent_conflict', {
      axis: 'surface',
      reason: 'legacy_mode_conflicts_with_axis',
      requested: pinnedSurface,
      legacyModeIntent: rawMode
    });
  }
  if (pinnedModel !== null && normCompact(pinnedModel) !== 'default') {
    return {
      model: pinnedModel,
      effort: pinnedEffort !== null ? pinnedEffort : 'medium'
    };
  }
  return {
    effort: pinnedEffort !== null ? pinnedEffort : 1
  };
}

// Pure conditionally aware planner for ChatGPT's two-view merged picker.
// Evaluates legacy mode aliases, model, effort/sliderIndex, workspace surface
// (chat/work), Deep Research compatibility, and Fast toggle BEFORE touching
// the composer.
export function resolveChatGptPickerPlan({
  pickerIntent,
  options,
  research = false,
  activeMode = 'chatgpt'
} = {}) {
  if (activeMode && String(activeMode).toLowerCase() !== 'chatgpt') {
    throw pickerError('surface_incompatible_with_model', {
      axis: 'surface',
      reason: 'codex_mode_refused',
      activeMode,
      availableOptions: options
    });
  }

  const baseIntent = pickerIntent || { model: null, effort: null, surface: null, fast: null, optOut: false, legacyModeIntent: null };
  const aliasPatch = resolveLegacyAliases(baseIntent);
  const intent = aliasPatch ? mergeResolvedLegacyAliases(baseIntent, aliasPatch) : baseIntent;
  const models = Array.isArray(options?.models) ? options.models : [];
  const defaultModel = models.find((m) => normCompact(m.label) === 'default' && !m.disabled) || null;
  const currentModel = options?.current?.model || null;
  const isCurrentlyDefault = !currentModel || normCompact(currentModel) === 'default';

  // 1. Resolve explicit model if requested.
  let targetModel = null;
  let switchingBackToDefault = false;
  if (intent.model !== null) {
    targetModel = models.find((m) => modelMatchesQuery(m.label, intent.model) || modelMatchesQuery(m.optionId, intent.model)) || null;
    if (!targetModel) {
      throw pickerError('model_intent_unsupported', {
        axis: 'model',
        requested: intent.model,
        availableOptions: options
      });
    }
    if (targetModel.disabled) {
      throw pickerError('model_intent_unsupported', {
        axis: 'model',
        reason: 'option_disabled',
        requested: intent.model,
        availableOptions: options
      });
    }
  } else if (
    !isCurrentlyDefault &&
    defaultModel &&
    (intent.surface === 'chat' || intent.effort !== null || intent.legacyModeIntent !== null || intent.fast !== null)
  ) {
    // ChatGPT persists a previous View-2 model selection (e.g. GPT-6.1 Terra,
    // which has only a 3-step Work slider) across tabs. When a caller targets
    // Chat surface, a 6-level Power slider step, a legacy mode alias, or Fast
    // without naming a non-Default model, switch View 2 back to `Default` so
    // the 6-level Power slider is restored before applying effort/surface/fast.
    targetModel = defaultModel;
    switchingBackToDefault = true;
  }

  const useSixStepDefaultCatalog =
    switchingBackToDefault ||
    (targetModel && normCompact(targetModel.label) === 'default');
  const efforts = useSixStepDefaultCatalog
    ? CHATGPT_POWER_SLIDER_STEPS.map((s) => ({ ...s, selected: false, disabled: false }))
    : (Array.isArray(options?.efforts) && options.efforts.length > 0
        ? options.efforts
        : CHATGPT_POWER_SLIDER_STEPS.map((s) => ({ ...s, selected: false, disabled: false })));

  // 2. Resolve target slider step / effort.
  let targetStep = null;
  const canonicalLegacyMode = intent.legacyModeIntent
    ? normalizeChatGptModeIntent(intent.legacyModeIntent, { fallback: null })
    : null;

  if (intent.effort !== null) {
    let candidates = efforts.filter((e) => !e.disabled && effortMatchesStep(e, intent.effort));
    if (targetModel && normCompact(targetModel.label) !== 'default') {
      const modelScoped = candidates.filter((e) => e.modelLabel && modelMatchesQuery(e.modelLabel, targetModel.label));
      if (modelScoped.length > 0) candidates = modelScoped;
      else if (Array.isArray(targetModel.compatibleEfforts)) {
        const compatIds = new Set(targetModel.compatibleEfforts.map((c) => c.sliderIndex ?? normToken(c.label)));
        candidates = candidates.filter((e) => compatIds.has(e.sliderIndex) || compatIds.has(normToken(e.label)));
      }
    }
    if (candidates.length === 0 && canonicalLegacyMode === 'extended-pro' && !targetModel && efforts.length >= 3) {
      const highest = efforts.at(-1);
      if (highest && !highest.disabled) candidates = [highest];
    }
    if (candidates.length === 0) {
      throw pickerError('effort_intent_unsupported', {
        axis: 'effort',
        requested: intent.effort,
        model: targetModel?.label || null,
        availableOptions: options
      });
    }
    if (candidates.length > 1) {
      // If caller pinned surface: 'chat' or 'work', narrow by surface first.
      if (intent.surface) {
        const surfaceFiltered = candidates.filter((e) => e.impliedSurface === intent.surface);
        if (surfaceFiltered.length === 1) candidates = surfaceFiltered;
      }
    }
    if (candidates.length > 1) {
      // Bare effort: 'medium' on 6-level Default slider (where both 6.2 Sol Medium step 1
      // and 6.3 Astra Medium step 4 exist) fails closed with picker_intent_ambiguous.
      throw pickerError('picker_intent_ambiguous', {
        axis: 'effort',
        requested: intent.effort,
        candidates: candidates.map((c) => ({
          sliderIndex: c.sliderIndex,
          label: c.label,
          modelLabel: c.modelLabel || null
        })),
        availableOptions: options
      });
    }
    targetStep = candidates[0];
  } else if (intent.surface !== null && !targetModel) {
    // Surface-only request without explicit model or effort:
    if (intent.surface === 'chat') {
      targetStep = efforts.find((e) => e.impliedSurface === 'chat' && !e.disabled) || null;
      if (!targetStep) {
        throw pickerError('surface_incompatible_with_model', {
          axis: 'surface',
          requested: 'chat',
          availableOptions: options
        });
      }
    } else if (intent.surface === 'work') {
      const currentStep = efforts.find((e) => e.selected && e.impliedSurface === 'work' && !e.disabled);
      targetStep = currentStep || efforts.find((e) => e.impliedSurface === 'work' && !e.disabled) || null;
      if (!targetStep) {
        throw pickerError('surface_incompatible_with_model', {
          axis: 'surface',
          requested: 'work',
          availableOptions: options
        });
      }
    }
  }

  // 3. Validate surface compatibility against resolved model and step.
  const effectiveSurface = targetStep?.impliedSurface && targetStep.impliedSurface !== 'unknown'
    ? targetStep.impliedSurface
    : targetModel?.impliedSurface && targetModel.impliedSurface !== 'unknown'
      ? targetModel.impliedSurface
      : options?.current?.surface || 'unknown';

  if (intent.surface !== null && effectiveSurface !== 'unknown' && effectiveSurface !== intent.surface) {
    throw pickerError('surface_incompatible_with_model', {
      axis: 'surface',
      requested: intent.surface,
      impliedSurface: effectiveSurface,
      model: targetModel?.label || targetStep?.modelLabel || null,
      availableOptions: options
    });
  }

  // 4. Deep Research incompatibility guard evaluated AFTER targetStep and
  //    targetModel resolve so pinned Work steps (e.g. effort: 5 or
  //    modeIntent: 'extended-pro') fail closed while unpinned research stays
  //    free to auto-switch to Chat/Instant.
  if (research) {
    const pinnedWorkModel = Boolean(targetModel && targetModel.impliedSurface === 'work');
    const pinnedWorkStep = Boolean(targetStep && targetStep.impliedSurface === 'work');
    if (intent.surface === 'work' || pinnedWorkModel || pinnedWorkStep) {
      throw pickerError('surface_incompatible_with_model', {
        axis: 'surface',
        reason: pinnedWorkModel
          ? 'research_incompatible_with_work_model'
          : 'research_incompatible_with_work_surface',
        requested: intent.surface || targetModel?.label || targetStep?.label || intent.effort || intent.legacyModeIntent,
        availableOptions: options
      });
    }
  }

  // Also check explicit model vs explicit slider step surface/model conflict.
  if (targetModel && targetStep && normCompact(targetModel.label) !== 'default') {
    if (targetStep.modelLabel && !modelMatchesQuery(targetStep.modelLabel, targetModel.label)) {
      throw pickerError('effort_intent_unsupported', {
        axis: 'effort',
        reason: 'step_belongs_to_other_model',
        requested: intent.effort,
        model: targetModel.label,
        availableOptions: options
      });
    }
  }

  // 5. Validate Fast toggle compatibility (`fast: true` on non-Astra fails closed; `fast: false` allowed as no-op).
  const currentStep = efforts.find((e) => e.selected) || null;
  const effectiveFastSupport = targetStep
    ? targetStep.supportsFast
    : targetModel
      ? targetModel.supportsFast
      : currentStep
        ? currentStep.supportsFast
        : 'unknown';

  if (intent.fast === true && effectiveFastSupport === false) {
    throw pickerError('fast_toggle_unsupported', {
      axis: 'fast',
      requested: true,
      model: targetModel?.label || targetStep?.modelLabel || options?.current?.model || null,
      availableOptions: options
    });
  }

  return Object.freeze({
    targetModel,
    targetStep,
    targetSurface: intent.surface || (effectiveSurface !== 'unknown' ? effectiveSurface : null),
    targetFast: intent.fast,
    requiresView2: Boolean(targetModel && (switchingBackToDefault || !targetModel.selected)),
    requiresOlderModels: Boolean(targetModel && targetModel.group === 'older')
  });
}

// Page-side reader for ChatGPT's two-view merged picker.
// Enforces occlusion + hit-test filtering (`h.isActionable`) so View 2 items
// behind an `opacity: 0` ancestor are NEVER treated as clickable while View 1 is active.
// When called with `{ focusOlderTrigger: true }`, focuses and dispatches hover
// pointer events on the shared Older-models SubTrigger and returns a boolean.
export function readChatGptTwoViewPickerDom(a, h) {
  const olderTriggerNode = Array.from(document.querySelectorAll('[role="menuitem"], [aria-haspopup="menu"]'))
    .find((node) =>
      node.getAttribute('aria-haspopup') === 'menu' &&
      h.isActionable(node) &&
      /older\s+models|legacy\s+models/i.test(`${h.textOf(node)} ${node.getAttribute('aria-label') || ''}`)
    ) || null;

  if (a?.focusOlderTrigger) {
    if (!olderTriggerNode) return false;
    const r = olderTriggerNode.getBoundingClientRect();
    const cx = Math.round(r.left + r.width / 2);
    const cy = Math.round(r.top + r.height / 2);
    try { olderTriggerNode.focus?.(); } catch {}
    try {
      if (typeof PointerEvent === 'function') {
        olderTriggerNode.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true, pointerType: 'mouse', clientX: cx, clientY: cy }));
        olderTriggerNode.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', clientX: cx, clientY: cy }));
      }
    } catch {}
    return true;
  }

  const modePrefix = 'Switch mode, current mode:';
  const modeSwitches = Array.from(document.querySelectorAll(`button[aria-label^="${modePrefix}"]`));
  const modeSwitch = modeSwitches.find(h.visible) || modeSwitches[0] || null;
  const activeMode = (modeSwitch?.getAttribute?.('aria-label') || '').slice(modePrefix.length).trim().toLowerCase() || 'chatgpt';

  const trigger = h.firstActionable([
    'button[data-composer-navigation-target="reasoning"]',
    'button[aria-label^="Select ChatGPT model"]',
    '[data-testid="model-switcher-dropdown-button"]'
  ]);
  const triggerText = trigger ? h.textOf(trigger).replace(/\s+/g, ' ').trim() : null;
  const reasoningAttr = trigger?.getAttribute?.('data-selected-reasoning-effort') || null;
  const menuOpen = trigger?.getAttribute?.('aria-expanded') === 'true' ||
    Boolean(h.firstActionable(['[data-merged-picker="true"]', '[role="menu"]']));

  // Check ancestor visual hiding (opacity: 0 / display: none / visibility: hidden
  // / inert). Note that Radix wraps the Power slider thumb `[role="slider"]` inside
  // an inner `<span aria-hidden="true">` even while the Power row itself is active
  // in View 1, whereas inactive View 1/2 panels always carry ancestor `opacity: 0`
  // or `inert`. Check `aria-hidden="true"` on the Power row container, not the thumb.
  const isViewOccluded = (node, { checkAriaHidden = true } = {}) => {
    if (!node) return true;
    for (let cur = node; cur && cur.nodeType === 1; cur = cur.parentElement) {
      if (cur.hasAttribute?.('inert')) return true;
      if (checkAriaHidden && cur.getAttribute?.('aria-hidden') === 'true') return true;
      const style = window.getComputedStyle(cur);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        parseFloat(style.opacity || '1') === 0
      ) {
        return true;
      }
    }
    return false;
  };

  const powerControl = Array.from(document.querySelectorAll('[role="menuitem"][aria-label="Power"]'))
    .find((node) => h.visible(node) && !isViewOccluded(node, { checkAriaHidden: true })) || null;
  const sliderCandidates = [
    ...(powerControl ? Array.from(powerControl.querySelectorAll('[role="slider"]')) : []),
    ...Array.from(document.querySelectorAll('[role="slider"]'))
  ];
  const slider = sliderCandidates.find((node) =>
    h.visible(node) &&
    !isViewOccluded(node, { checkAriaHidden: false }) &&
    Number.isFinite(Number(node.getAttribute('aria-valuenow')))
  ) || null;
  let sliderInfo = null;
  if (slider) {
    const min = Number(slider.getAttribute('aria-valuemin'));
    const max = Number(slider.getAttribute('aria-valuemax'));
    const now = Number(slider.getAttribute('aria-valuenow'));
    const describedIds = [powerControl, slider]
      .flatMap((n) => String(n?.getAttribute?.('aria-describedby') || '').split(/\s+/))
      .filter(Boolean);
    const statusText = describedIds
      .map((id) => h.textOf(document.getElementById(id)).replace(/\s+/g, ' ').trim())
      .find(Boolean) || String(slider.getAttribute('aria-valuetext') || '').trim();
    const trackNode =
      powerControl?.querySelector?.('[data-model-reasoning-effort-slider] > [data-orientation="horizontal"]') ||
      powerControl?.querySelector?.('[data-model-reasoning-effort-slider]') ||
      powerControl ||
      slider.parentElement?.closest?.('[data-orientation="horizontal"]') ||
      slider;
    const thumbRect = h.rectOf(slider);
    const trackRect = trackNode && h.visible(trackNode) ? h.rectOf(trackNode) : thumbRect;
    const effectiveRect = trackRect && trackRect.w >= thumbRect.w ? trackRect : thumbRect;
    sliderInfo = {
      min: Number.isFinite(min) ? min : 0,
      max: Number.isFinite(max) ? max : 5,
      value: Number.isFinite(now) ? now : null,
      statusText,
      rect: effectiveRect,
      thumbRect
    };
  }

  const fastNode = h.firstActionable(['[role="menuitemcheckbox"][aria-label="Fast"]']);
  const fastToggle = fastNode
    ? {
        checked: fastNode.getAttribute('aria-checked') === 'true',
        disabled: fastNode.getAttribute('aria-disabled') === 'true',
        rect: h.rectOf(fastNode)
      }
    : null;

  const viewToggleNode = h.firstActionable(['[role="menuitem"][data-model-picker-view-toggle="true"]', '[data-model-picker-view-toggle="true"]']);
  const viewToggle = viewToggleNode
    ? { label: h.textOf(viewToggleNode).replace(/\s+/g, ' ').trim(), rect: h.rectOf(viewToggleNode) }
    : null;

  const olderTrigger = olderTriggerNode
    ? {
        label: h.textOf(olderTriggerNode).replace(/\s+/g, ' ').trim(),
        expanded: olderTriggerNode.getAttribute('aria-expanded') === 'true' || olderTriggerNode.getAttribute('data-state') === 'open',
        rect: h.rectOf(olderTriggerNode)
      }
    : null;

  // Read ONLY actionable menu items (skipping opacity: 0 occluded View 2 items).
  const modelItems = [];
  const menuItems = Array.from(document.querySelectorAll('button, a, li, label, [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], [role="radio"], [data-radix-collection-item]'))
    .filter((node) =>
      (node.getAttribute('role') === 'menuitem' || node.getAttribute('role') === 'menuitemradio') &&
      h.isActionable(node) &&
      node.getAttribute('data-model-picker-view-toggle') !== 'true' &&
      node.getAttribute('aria-label') !== 'Power' &&
      node !== powerControl &&
      node !== olderTriggerNode
    );
  for (const node of menuItems) {
    const raw = h.textOf(node).replace(/\s+/g, ' ').trim();
    if (!raw) continue;
    const isOlderSubmenu = Boolean(node.closest?.('[data-older-models-menu="true"], [data-submenu="older-models"]'));
    const impliedAttr = String(node.getAttribute('data-implied-surface') || '').toLowerCase();
    const fastAttr = node.getAttribute('data-supports-fast');
    modelItems.push({
      optionId: node.getAttribute('data-model-id') || node.getAttribute('data-testid') || raw,
      rawLabel: raw,
      group: isOlderSubmenu ? 'older' : 'primary',
      selected: node.getAttribute('aria-checked') === 'true' || node.getAttribute('data-selected') === 'true' || node.getAttribute('data-state') === 'checked',
      disabled: node.getAttribute('aria-disabled') === 'true' || Boolean(node.disabled),
      impliedSurface: impliedAttr === 'chat' || impliedAttr === 'work' ? impliedAttr : null,
      supportsFast: fastAttr === 'true' ? true : fastAttr === 'false' ? false : null,
      rect: h.rectOf(node)
    });
  }

  return {
    url: String(location.href || ''),
    activeMode,
    trigger: trigger ? { text: triggerText, reasoningAttr, rect: h.rectOf(trigger) } : null,
    menuOpen,
    slider: sliderInfo,
    fastToggle,
    viewToggle,
    olderTrigger,
    modelItems
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForPickerState(read, predicate, { timeoutMs = 1_500, pollMs = 60 } = {}) {
  let state = await read();
  if (predicate(state)) return state;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(Math.min(pollMs, Math.max(10, deadline - Date.now())));
    state = await read();
    if (predicate(state)) return state;
  }
  return state;
}

async function clickCenter(page, rect) {
  const x = Math.round(rect.x + rect.w / 2);
  const y = Math.round(rect.y + rect.h / 2);
  await page.moveMouse(x, y);
  await sleep(10);
  await page.mouseDown(x, y, { button: 'left', clickCount: 1 });
  await sleep(30);
  await page.mouseUp(x, y, { button: 'left', clickCount: 1 });
}

// Opens the composer model picker with one hydration-safe cold-start retry.
async function openPickerMenuWithRetry(page, read, {
  waitMs = 1_500,
  triggerWaitMs = 2_500,
  retryDelayMs = 250,
  readyPredicate = (s) => Boolean(s?.menuOpen && (s?.slider || s?.viewToggle || (s?.modelItems?.length > 0)))
} = {}) {
  let openedMenu = false;
  let state = await waitForPickerState(
    read,
    (s) => Boolean(s?.menuOpen || s?.trigger?.rect),
    { timeoutMs: triggerWaitMs, pollMs: 80 }
  );
  if (!state?.menuOpen && state?.trigger?.rect) {
    await clickCenter(page, state.trigger.rect);
    openedMenu = true;
    state = await waitForPickerState(read, readyPredicate, { timeoutMs: waitMs });
    // Right after cold start the composer trigger can finish hydrating mid-click;
    // retry once if the menu did not open on the first click.
    if (!state?.menuOpen && state?.trigger?.rect) {
      await sleep(retryDelayMs);
      const refreshed = await read();
      if (!refreshed?.menuOpen && refreshed?.trigger?.rect) {
        await clickCenter(page, refreshed.trigger.rect);
        state = await waitForPickerState(read, readyPredicate, { timeoutMs: waitMs });
      } else {
        state = refreshed;
      }
    }
  }
  return { state, openedMenu };
}

async function openOlderModelsSubmenu(page, read, olderTrigger, beforeCount, { timeoutMs = 1_200 } = {}) {
  const opened = (s) => (s?.modelItems?.length || 0) > beforeCount;
  // Wait briefly for View 2 slide-in animation to settle, then re-read the exact post-transition rect.
  await sleep(180);
  const settled = await read().catch(() => null);
  const targetRect = settled?.olderTrigger?.rect || olderTrigger.rect;
  const cx = Math.round(targetRect.x + targetRect.w / 2);
  const cy = Math.round(targetRect.y + targetRect.h / 2);
  await page.moveMouse(Math.max(0, cx - 12), cy);
  await sleep(30);
  await page.moveMouse(cx, cy);
  let state = await waitForPickerState(read, opened, { timeoutMs: Math.min(timeoutMs, 550), pollMs: 50 });
  if (opened(state)) return state;
  // Unfocused/hidden Electron windows may not fire Radix hover timers from OS-level mouseMove;
  // focus the SubTrigger and dispatch pointerenter/pointermove + ArrowRight directly.
  await page.evaluate(pageScript(readChatGptTwoViewPickerDom, { focusOlderTrigger: true })).catch(() => {});
  state = await waitForPickerState(read, opened, { timeoutMs: Math.min(timeoutMs, 450), pollMs: 50 });
  if (opened(state)) return state;
  await page.sendKey('ArrowRight').catch(() => {});
  state = await waitForPickerState(read, opened, { timeoutMs: Math.min(timeoutMs, 500), pollMs: 50 });
  if (opened(state)) return state;
  await clickCenter(page, targetRect);
  return await waitForPickerState(read, opened, { timeoutMs: Math.min(timeoutMs, 500), pollMs: 50 });
}

async function dismissOpenMenus(page, read, { maxEscapes = 3 } = {}) {
  for (let i = 0; i < maxEscapes; i += 1) {
    await page.sendKey('Escape').catch(() => {});
    const afterEsc = await waitForPickerState(read, (s) => !s?.menuOpen, { timeoutMs: 350, pollMs: 50 }).catch(() => null);
    if (!afterEsc?.menuOpen) break;
  }
}

function focusActiveSlider(_a, h) {
  const isSliderHidden = (node) => {
    for (let cur = node; cur && cur.nodeType === 1; cur = cur.parentElement) {
      if (cur.hasAttribute?.('inert')) return true;
      const style = window.getComputedStyle(cur);
      if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') === 0) return true;
    }
    return false;
  };
  const slider = Array.from(document.querySelectorAll('[role="slider"]'))
    .find((node) => h.visible(node) && !isSliderHidden(node) && Number.isFinite(Number(node.getAttribute('aria-valuenow')))) || null;
  if (!slider) return false;
  try { slider.focus?.(); } catch {}
  return document.activeElement === slider;
}

async function moveSliderToStep(page, read, slider, targetIndex) {
  const min = slider.min ?? 0;
  const max = slider.max ?? 5;
  const steps = Math.max(1, max - min);
  const fraction = (targetIndex - min) / steps;
  const trackInset = Math.min(14, Math.max(0, slider.rect.w / 4));
  const usableW = Math.max(0, slider.rect.w - trackInset * 2);
  const targetX = Math.round(slider.rect.x + trackInset + usableW * fraction);
  const targetY = Math.round(slider.rect.y + slider.rect.h / 2);

  // Stage 1: Direct track click at target mark.
  await page.moveMouse(targetX, targetY);
  await sleep(10);
  await page.mouseDown(targetX, targetY, { button: 'left', clickCount: 1 });
  await sleep(30);
  await page.mouseUp(targetX, targetY, { button: 'left', clickCount: 1 });
  let state = await waitForPickerState(read, (s) => s?.slider?.value === targetIndex, { timeoutMs: 400, pollMs: 50 });
  if (state?.slider?.value === targetIndex || !state?.slider) return state;

  // Stage 2: Drag thumb from its current center to the target mark.
  if (state.slider.thumbRect && state.slider.thumbRect.w > 0 && state.slider.thumbRect.h > 0) {
    const thumbX = Math.round(state.slider.thumbRect.x + state.slider.thumbRect.w / 2);
    const thumbY = Math.round(state.slider.thumbRect.y + state.slider.thumbRect.h / 2);
    await page.moveMouse(thumbX, thumbY);
    await sleep(20);
    await page.mouseDown(thumbX, thumbY, { button: 'left', clickCount: 1 });
    await sleep(60);
    await page.moveMouse(targetX, targetY);
    await sleep(40);
    await page.mouseUp(targetX, targetY, { button: 'left', clickCount: 1 });
    state = await waitForPickerState(read, (s) => s?.slider?.value === targetIndex, { timeoutMs: 400, pollMs: 50 });
    if (state?.slider?.value === targetIndex || !state?.slider) return state;
  }

  // Stage 3: Focus `[role="slider"]` directly in-page (bypassing pointer-events: none
  // wrappers) and step with ArrowLeft/ArrowRight one notch at a time.
  const focused = await page.evaluate(pageScript(focusActiveSlider, {})).catch(() => false);
  if (!focused) {
    await clickCenter(page, state.slider.thumbRect || state.slider.rect);
  }
  await sleep(80);
  for (let i = 0; i < 8 && state?.slider && state.slider.value !== targetIndex; i += 1) {
    const key = state.slider.value < targetIndex ? 'ArrowRight' : 'ArrowLeft';
    const before = state.slider.value;
    await page.sendKey(key);
    state = await waitForPickerState(read, (s) => s?.slider?.value !== before, { timeoutMs: 350, pollMs: 40 });
    if (state?.slider?.value === before) break;
  }
  return state;
}

// Read-only conditionally aware discovery of ChatGPT's two-view merged picker
// (View 1 slider + Fast; View 2 models + Older models). Restores ONLY the
// overlays opened by this discovery call without mutating active selection.
export async function discoverChatGptProviderOptions(page, { tabId = null, waitMs = 1_500 } = {}) {
  const read = () => page.evaluate(pageScript(readChatGptTwoViewPickerDom, {}));
  let openedMenu = false;
  let switchedToView2 = false;
  let openedOlderModels = false;

  try {
    const opened = await openPickerMenuWithRetry(page, read, {
      waitMs,
      triggerWaitMs: Math.max(80, Math.min(waitMs, 3_000)),
      retryDelayMs: Math.min(250, waitMs),
      readyPredicate: (s) => Boolean(s?.menuOpen && (s?.slider || s?.viewToggle || (s?.modelItems?.length > 0)))
    });
    let state = opened.state;
    openedMenu = opened.openedMenu;

    const view1Slider = state?.slider || null;
    const view1Fast = state?.fastToggle || null;
    const activeMode = state?.activeMode || 'chatgpt';
    const currentIndex = Number.isSafeInteger(view1Slider?.value) ? view1Slider.value : null;

    let rawModels = [...(state?.modelItems || [])];

    // Toggle to View 2 via `data-model-picker-view-toggle` if present and actionable.
    if (state?.viewToggle?.rect) {
      await clickCenter(page, state.viewToggle.rect);
      switchedToView2 = true;
      state = await waitForPickerState(
        read,
        (s) => Boolean((s?.modelItems?.length > 0) && !s?.slider && s?.olderTrigger?.rect),
        { timeoutMs: Math.min(waitMs, 700) }
      );
      if (!state?.modelItems?.length || state?.slider) {
        state = await waitForPickerState(
          read,
          (s) => Boolean((s?.modelItems?.length > 0) && !s?.slider),
          { timeoutMs: waitMs }
        );
      }
      rawModels = [...(state?.modelItems || [])];

      if (state?.olderTrigger?.rect && !state.olderTrigger.expanded) {
        const beforeCount = rawModels.length;
        openedOlderModels = true;
        const afterOlder = await openOlderModelsSubmenu(page, read, state.olderTrigger, beforeCount, {
          timeoutMs: Math.min(waitMs, 1_200)
        });
        const existingIds = new Set(rawModels.map((m) => normalizeOptionLabel(m.rawLabel)));
        for (const item of afterOlder?.modelItems || []) {
          const clean = normalizeOptionLabel(item.rawLabel);
          if (!existingIds.has(clean)) {
            existingIds.add(clean);
            rawModels.push({ ...item, group: 'older' });
          }
        }
      }
    }

    const preliminarySelected = rawModels.find((m) => m.selected);
    const preliminarySelectedLabel = preliminarySelected ? normalizeOptionLabel(preliminarySelected.rawLabel) : null;
    const isDefaultSixLevelSlider = Boolean(
      view1Slider &&
      (view1Slider.max ?? 5) === 5 &&
      (!preliminarySelectedLabel || normCompact(preliminarySelectedLabel) === 'default')
    );
    const currentStepMeta = isDefaultSixLevelSlider && currentIndex !== null
      ? (CHATGPT_POWER_SLIDER_STEPS[currentIndex] || null)
      : null;

    const statusEffortLabel = !isDefaultSixLevelSlider && view1Slider?.statusText
      ? String(view1Slider.statusText).split(',')[0].trim() || null
      : null;

    const efforts = view1Slider
      ? (isDefaultSixLevelSlider
          ? CHATGPT_POWER_SLIDER_STEPS.map((step) => ({
              ...step,
              selected: step.sliderIndex === currentIndex,
              disabled: false
            }))
          : Array.from({ length: Math.max(1, (view1Slider.max ?? 0) - (view1Slider.min ?? 0) + 1) }, (_, idx) => {
              const sliderIndex = (view1Slider.min ?? 0) + idx;
              const stepModel = preliminarySelectedLabel || null;
              const implied = stepModel ? inferImpliedSurface(stepModel) : 'work';
              return {
                sliderIndex,
                optionId: `step-${sliderIndex}`,
                label: sliderIndex === currentIndex && statusEffortLabel ? statusEffortLabel : `Level ${sliderIndex + 1}`,
                modelLabel: stepModel,
                effortToken: null,
                impliedSurface: implied === 'unknown' ? 'work' : implied,
                supportsFast: stepModel ? inferSupportsFast(stepModel) : false,
                selected: sliderIndex === currentIndex,
                disabled: false
              };
            }))
      : [];

    const models = rawModels.map((item) => {
      const label = normalizeOptionLabel(item.rawLabel);
      const isAstra = normCompact(label).includes('63astra');
      const isSol = normCompact(label).includes('62sol');
      return {
        optionId: item.optionId || label,
        label,
        sublabel: null,
        group: item.group || 'primary',
        selected: Boolean(item.selected),
        disabled: Boolean(item.disabled),
        impliedSurface: inferImpliedSurface(label, item.impliedSurface),
        supportsFast: inferSupportsFast(label, item.supportsFast),
        compatibleEfforts: isAstra
          ? CHATGPT_POWER_SLIDER_STEPS.filter((s) => s.modelLabel === '6.3 Astra')
          : isSol
            ? CHATGPT_POWER_SLIDER_STEPS.filter((s) => s.modelLabel === '6.2 Sol')
            : normCompact(label) === 'default'
              ? CHATGPT_POWER_SLIDER_STEPS
              : 'unknown'
      };
    });

    const selectedModel = models.find((m) => m.selected)?.label || currentStepMeta?.modelLabel || null;
    const currentSurface = currentStepMeta?.impliedSurface || (selectedModel ? inferImpliedSurface(selectedModel) : null);

    return {
      activeMode,
      snapshot: createProviderOptionsSnapshot({
        vendorId: 'chatgpt',
        tabId,
        url: state?.url || '',
        current: {
          model: selectedModel,
          effort: currentStepMeta?.label || statusEffortLabel || null,
          sliderIndex: currentIndex,
          surface: currentSurface === 'chat' || currentSurface === 'work' ? currentSurface : null,
          fast: view1Fast ? view1Fast.checked : null,
          rawLabel: state?.trigger?.text || null,
          slug: null
        },
        models,
        efforts,
        surfaces: [
          { id: 'chat', label: 'Chat', active: currentSurface === 'chat', supported: activeMode === 'chatgpt' },
          { id: 'work', label: 'Work', active: currentSurface === 'work', supported: activeMode === 'chatgpt' }
        ],
        tools: [
          { id: 'research', label: 'Deep research', supported: activeMode === 'chatgpt', active: false }
        ]
      })
    };
  } finally {
    // Restore ONLY overlays opened by discovery without changing active selection.
    if (openedOlderModels) {
      await page.sendKey('Escape').catch(() => {});
      await sleep(60);
    }
    if (switchedToView2) {
      const current = await read().catch(() => null);
      if (!current?.slider && current?.viewToggle?.rect) {
        await clickCenter(page, current.viewToggle.rect).catch(() => {});
        await waitForPickerState(read, (s) => Boolean(s?.slider || !s?.menuOpen), { timeoutMs: 500, pollMs: 40 }).catch(() => null);
      }
    }
    if (openedMenu) {
      await dismissOpenMenus(page, read);
    }
  }
}

// Applies a multi-axis ChatGPT PickerIntent across View 1 (6-level Power slider
// + Fast) and View 2 (models + Older models), NEVER clicking occluded opacity: 0
// items, and re-reading ALL requested axes before returning confirmed.
export async function applyChatGptTwoViewPicker(page, {
  pickerIntent,
  research = false,
  tabId = null,
  timeoutMs = 15_000
} = {}) {
  const menuWaitMs = Math.max(80, Math.min(1_500, Math.floor(timeoutMs / 4)));
  const triggerWaitMs = Math.max(80, Math.min(2_500, Math.floor(timeoutMs / 3)));

  // Fail closed on legacy alias contradictions before touching the page.
  resolveLegacyAliases(pickerIntent);

  const { activeMode, snapshot: availableOptions } = await discoverChatGptProviderOptions(page, {
    tabId,
    waitMs: menuWaitMs
  });
  const plan = resolveChatGptPickerPlan({
    pickerIntent,
    options: availableOptions,
    research,
    activeMode
  });

  const read = () => page.evaluate(pageScript(readChatGptTwoViewPickerDom, {}));
  let openedMenu = false;

  try {
    await sleep(Math.min(120, menuWaitMs));
    const opened = await openPickerMenuWithRetry(page, read, {
      waitMs: menuWaitMs,
      triggerWaitMs,
      retryDelayMs: Math.min(200, menuWaitMs),
      readyPredicate: (s) => Boolean(s?.menuOpen && (s?.slider || (s?.modelItems?.length > 0)))
    });
    let state = opened.state;
    openedMenu = opened.openedMenu;

    // 1. Select model in View 2 (or Older models) if required.
    if (plan.requiresView2 && plan.targetModel) {
      if (state?.viewToggle?.rect) {
        await clickCenter(page, state.viewToggle.rect);
        state = await waitForPickerState(read, (s) => Boolean((s?.modelItems?.length > 0) && !s?.slider), { timeoutMs: menuWaitMs });
      }
      if (plan.requiresOlderModels && state?.olderTrigger?.rect && !state.olderTrigger.expanded) {
        const beforeCount = state?.modelItems?.length || 0;
        state = await openOlderModelsSubmenu(page, read, state.olderTrigger, beforeCount, { timeoutMs: Math.min(menuWaitMs, 1_200) });
      }
      const match = (state?.modelItems || []).find((item) =>
        modelMatchesQuery(item.rawLabel, plan.targetModel.label)
      );
      if (!match || match.disabled) {
        throw pickerError('model_intent_unsupported', {
          axis: 'model',
          requested: plan.targetModel.label,
          availableOptions
        });
      }
      await clickCenter(page, match.rect);
      const selectingDefault = normCompact(plan.targetModel.label) === 'default';
      state = await waitForPickerState(
        read,
        (s) => !s?.menuOpen ||
          (selectingDefault
            ? Boolean(s?.slider && (s.slider.max ?? 5) === 5)
            : Boolean(s?.slider || (s?.modelItems || []).find((i) => modelMatchesQuery(i.rawLabel, plan.targetModel.label))?.selected)),
        { timeoutMs: Math.min(menuWaitMs, 1_200) }
      );
    }

    // 2. Select slider step in View 1 if required.
    if (plan.targetStep) {
      if (!state?.slider && (state?.modelItems?.length > 0) && state?.viewToggle?.rect) {
        await clickCenter(page, state.viewToggle.rect);
        state = await waitForPickerState(read, (s) => Boolean(s?.slider), { timeoutMs: menuWaitMs });
      }
      if (!state?.menuOpen && state?.trigger?.rect) {
        await clickCenter(page, state.trigger.rect);
        openedMenu = true;
        state = await waitForPickerState(read, (s) => Boolean(s?.slider || (s?.modelItems?.length > 0)), { timeoutMs: menuWaitMs });
        if (!state?.slider && (state?.modelItems?.length > 0) && state?.viewToggle?.rect) {
          await clickCenter(page, state.viewToggle.rect);
          state = await waitForPickerState(read, (s) => Boolean(s?.slider), { timeoutMs: menuWaitMs });
        }
      }
      if (!state?.slider) {
        throw pickerError('picker_confirmation_failed', {
          axis: 'effort',
          reason: `slider_missing:menu=${Boolean(state?.menuOpen)}:trigger=${Boolean(state?.trigger)}:viewToggle=${Boolean(state?.viewToggle)}:models=${state?.modelItems?.length || 0}`,
          availableOptions
        });
      }
      if (state.slider.value !== plan.targetStep.sliderIndex) {
        state = await moveSliderToStep(page, read, state.slider, plan.targetStep.sliderIndex);
      }
    }

    // 3. Apply explicit Fast checkbox (`true` or `false`) if requested.
    if (plan.targetFast !== null) {
      if (!state?.slider && (state?.modelItems?.length > 0) && state?.viewToggle?.rect) {
        await clickCenter(page, state.viewToggle.rect);
        state = await waitForPickerState(read, (s) => Boolean(s?.slider || s?.fastToggle), { timeoutMs: menuWaitMs });
      }
      if (!state?.menuOpen && state?.trigger?.rect) {
        await clickCenter(page, state.trigger.rect);
        openedMenu = true;
        state = await waitForPickerState(read, (s) => Boolean(s?.menuOpen), { timeoutMs: menuWaitMs });
      }
      if (!state?.fastToggle) {
        if (plan.targetFast === true) {
          throw pickerError('fast_toggle_unsupported', {
            axis: 'fast',
            requested: true,
            availableOptions
          });
        }
      } else if (state.fastToggle.checked !== plan.targetFast) {
        await clickCenter(page, state.fastToggle.rect);
        state = await waitForPickerState(read, (s) => s?.fastToggle?.checked === plan.targetFast, { timeoutMs: 600 });
      }
    }

    // 4. Re-read ALL requested axes after mutations to confirm before Send.
    // Clicking a Radix menuitemcheckbox (e.g. Fast) or menuitemradio can close
    // the popover; reopen once so slider + Fast state are freshly confirmed.
    let reread = await read();
    if (!reread?.menuOpen && (plan.targetStep || plan.targetFast !== null) && reread?.trigger?.rect) {
      await clickCenter(page, reread.trigger.rect);
      openedMenu = true;
      reread = await waitForPickerState(
        read,
        (s) => Boolean(s?.menuOpen && (s?.slider || s?.fastToggle)),
        { timeoutMs: menuWaitMs }
      );
    }
    const observedSlider = reread?.slider?.value ?? null;
    const targetIsDefault = !plan.targetModel || normCompact(plan.targetModel.label) === 'default';
    const isDefaultSixStepSlider = Boolean(reread?.slider && (reread.slider.max ?? 5) === 5 && targetIsDefault);
    const observedStep = isDefaultSixStepSlider && Number.isSafeInteger(observedSlider)
      ? (CHATGPT_POWER_SLIDER_STEPS[observedSlider] || null)
      : null;
    const statusEffortLabel = !observedStep && reread?.slider?.statusText
      ? String(reread.slider.statusText).split(',')[0].trim() || null
      : null;
    const hasFastControl = Boolean(reread?.fastToggle);
    const observedFast = hasFastControl ? reread.fastToggle.checked : false;
    const observedSurface = observedStep?.impliedSurface || plan.targetSurface || null;

    if (plan.targetStep && observedSlider !== plan.targetStep.sliderIndex) {
      throw pickerError('picker_confirmation_failed', {
        axis: 'effort',
        expected: plan.targetStep.sliderIndex,
        observed: observedSlider,
        availableOptions
      });
    }
    if (plan.targetFast !== null && observedFast !== plan.targetFast) {
      throw pickerError('picker_confirmation_failed', {
        axis: 'fast',
        expected: plan.targetFast,
        observed: observedFast,
        availableOptions
      });
    }
    if (pickerIntent?.surface && observedSurface && observedSurface !== pickerIntent.surface) {
      throw pickerError('surface_incompatible_with_model', {
        axis: 'surface',
        expected: pickerIntent.surface,
        observed: observedSurface,
        availableOptions
      });
    }

    return Object.freeze({
      confirmed: true,
      model: (plan.targetModel && normCompact(plan.targetModel.label) !== 'default')
        ? plan.targetModel.label
        : (observedStep?.modelLabel || plan.targetModel?.label || null),
      effort: observedStep?.label || statusEffortLabel || (plan.targetStep?.label ?? null),
      sliderIndex: observedSlider,
      surface: observedSurface,
      fast: plan.targetFast !== null ? observedFast : (hasFastControl ? observedFast : null),
      hasFastControl,
      availableOptions
    });
  } finally {
    if (openedMenu) {
      await dismissOpenMenus(page, read);
    }
  }
}

// Builds honest per-axis PickerVerification after an answer completes:
// - `model`, `effort`, `surface` verify from backend `/backend-api/conversations/<id>`
//   (`observed`, `source: 'response_metadata'`) for all live-observed `-wm`
//   `thinking_effort` values (`ultra` -> Pro, `extended` -> High,
//   `standard`/`medium` -> Medium, `min` -> Light), while unprobed/unknown
//   effort strings stay explicitly `unverified`.
// - `fast` reports `composer_confirmed` (`source: 'composer_checkbox'`) ONLY
//   when a Fast checkbox control was present; on models/steps without a Fast
//   control, `fast: false` records `{ requested: false, actual: false,
//   confirmedBeforeSend: false, afterAnswer: false, status: 'unverified',
//   source: 'no_fast_control' }`.
export function buildChatGptPickerVerification({
  requested = {},
  confirmedBeforeSend = {},
  responseModeEvidence = null
} = {}) {
  const slug = responseModeEvidence?.resolvedModelSlug || responseModeEvidence?.modelSlug || null;
  const thinkingEffort = responseModeEvidence?.thinkingEffort || null;
  const normalizedThinkingEffort = typeof thinkingEffort === 'string' ? thinkingEffort.trim().toLowerCase() : null;
  const mappedMode = modeIntentForResponseModeEvidence(responseModeEvidence);
  const isWorkSlug = Boolean(slug && /^gpt-\d+(?:[.-]\d+)*(?:-[a-z0-9]+)*-wm$/i.test(slug));
  const observedSurface = slug ? (slug.endsWith('-wm') ? 'work' : 'chat') : null;

  const modelStatus = slug
    ? (requested.model && !modelMatchesQuery(slug, requested.model) && normCompact(requested.model) !== 'default'
        ? (slug.includes('astra') && normCompact(requested.model).includes('astra') ? 'observed'
          : slug.includes('6-2') && normCompact(requested.model).includes('62sol') ? 'observed'
          : 'mismatch')
        : 'observed')
    : 'unverified';

  const observedEffortLabel =
    mappedMode === 'extended-pro' ? 'Pro'
      : mappedMode === 'thinking' ? 'Medium'
        : mappedMode === 'instant' ? 'Instant'
          : (isWorkSlug && normalizedThinkingEffort === 'extended') ? 'High'
            : (isWorkSlug && normalizedThinkingEffort === 'min') ? 'Light'
              : null;

  let effortStatus = 'unverified';
  if (observedEffortLabel) {
    const confirmedEff = confirmedBeforeSend?.effort || null;
    if (confirmedEff && normToken(confirmedEff) !== normToken(observedEffortLabel)) {
      effortStatus = 'mismatch';
    } else {
      effortStatus = 'observed';
    }
  }

  let surfaceStatus = 'unverified';
  if (observedSurface) {
    if (requested.surface && requested.surface !== observedSurface) {
      surfaceStatus = 'mismatch';
    } else {
      surfaceStatus = 'observed';
    }
  }

  let fastVerification = null;
  if (requested.fast !== null && requested.fast !== undefined) {
    const hasFastControl = typeof confirmedBeforeSend?.hasFastControl === 'boolean'
      ? confirmedBeforeSend.hasFastControl
      : (confirmedBeforeSend?.fast === true
          ? true
          : (confirmedBeforeSend?.model
              ? inferSupportsFast(confirmedBeforeSend.model) === true
              : false));
    if (hasFastControl) {
      fastVerification = createAxisVerification({
        requested: requested.fast,
        confirmedBeforeSend: confirmedBeforeSend?.fast ?? null,
        afterAnswer: null,
        status: 'composer_confirmed',
        source: 'composer_checkbox'
      });
    } else if (requested.fast === false) {
      fastVerification = createAxisVerification({
        requested: false,
        actual: false,
        confirmedBeforeSend: false,
        afterAnswer: false,
        status: 'unverified',
        source: 'no_fast_control'
      });
    } else {
      fastVerification = createAxisVerification({
        requested: true,
        actual: false,
        confirmedBeforeSend: false,
        afterAnswer: false,
        status: 'mismatch',
        source: 'no_fast_control'
      });
    }
  }

  return createPickerVerification({
    model: createAxisVerification({
      requested: requested.model ?? null,
      confirmedBeforeSend: confirmedBeforeSend?.model ?? null,
      afterAnswer: slug,
      status: modelStatus,
      source: slug ? 'response_metadata' : null
    }),
    effort: createAxisVerification({
      requested: requested.effort ?? requested.legacyModeIntent ?? null,
      confirmedBeforeSend: confirmedBeforeSend?.effort ?? null,
      afterAnswer: observedEffortLabel || thinkingEffort,
      status: effortStatus,
      source: observedEffortLabel ? 'response_metadata' : null
    }),
    surface: createAxisVerification({
      requested: requested.surface ?? null,
      confirmedBeforeSend: confirmedBeforeSend?.surface ?? null,
      afterAnswer: observedSurface,
      status: surfaceStatus,
      source: observedSurface ? 'response_metadata' : null
    }),
    fast: fastVerification
  });
}

// Pure provenance builders translating unified picker confirmations into the
// mode/model provenance records consumed by run progress and HTTP finalization.
export function buildModeIntentProvenance({ confirmation = null, activation = null, modeIntent = null, stage = 'before_send' } = {}) {
  const requestedIntent = normalizeChatGptModeIntent(modeIntent || activation?.targetIntent, { fallback: null });
  if (!requestedIntent && !activation?.targetIntent) return null;
  const confirmed = Boolean(confirmation ? confirmation.confirmed : activation?.active);
  const activeIntent = confirmation
    ? (confirmation.sliderIndex === 0 ? 'instant'
      : normToken(confirmation.effort) === 'pro' ? 'extended-pro'
      : normToken(confirmation.effort) === 'medium' || normToken(confirmation.effort) === 'thinking' ? 'thinking'
      : requestedIntent)
    : (activation?.activeIntent ? String(activation.activeIntent) : null);
  const at = new Date().toISOString();
  return {
    requestedIntent,
    targetIntent: requestedIntent || (activation?.targetIntent ? String(activation.targetIntent) : null),
    activeIntent,
    confirmed,
    reason: confirmation
      ? (confirmed ? 'two_view_picker_confirmed' : 'picker_confirmation_failed')
      : (clipText(activation?.reason || '', 160) || null),
    label: confirmation
      ? clipText([confirmation.model, confirmation.effort].filter(Boolean).join(' '), 160) || null
      : (clipText(activation?.label || '', 160) || null),
    clicked: confirmation ? true : (Array.isArray(activation?.attempts) && activation.attempts.length > 0),
    attempts: Array.isArray(activation?.attempts) ? activation.attempts.map((item) => ({ ...item })) : [],
    evidenceKind: confirmation ? 'two-view-picker' : (activation?.evidenceKind ? String(activation.evidenceKind) : null),
    powerMin: Number.isInteger(activation?.powerMin) ? activation.powerMin : (confirmation && Number.isInteger(confirmation.sliderIndex) ? 0 : null),
    powerMax: Number.isInteger(activation?.powerMax) ? activation.powerMax : (confirmation && Number.isInteger(confirmation.sliderIndex) ? 5 : null),
    powerIndex: Number.isInteger(confirmation?.sliderIndex) ? confirmation.sliderIndex : (Number.isInteger(activation?.powerIndex) ? activation.powerIndex : null),
    targetPowerIndex: Number.isInteger(confirmation?.sliderIndex) ? confirmation.sliderIndex : (Number.isInteger(activation?.targetPowerIndex) ? activation.targetPowerIndex : null),
    stage,
    ...(confirmed ? { confirmedAt: at } : { failedAt: at })
  };
}

export function buildModelIntentProvenance({ confirmation = null, activation = null, modelIntent = null, stage = 'before_prompt' } = {}) {
  const raw = modelIntent || activation?.targetIntent;
  const requestedIntent = typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  if (!requestedIntent) return null;
  const confirmed = Boolean(confirmation ? confirmation.confirmed : activation?.active);
  const activeIntent = confirmation
    ? (confirmation.model || requestedIntent)
    : (activation?.activeIntent ? String(activation.activeIntent) : null);
  const at = new Date().toISOString();
  return {
    requestedIntent,
    targetIntent: requestedIntent,
    activeIntent,
    confirmed,
    reason: confirmation
      ? (confirmed ? 'two_view_picker_confirmed' : 'picker_confirmation_failed')
      : (clipText(activation?.reason || '', 160) || null),
    label: confirmation
      ? clipText(confirmation.model || requestedIntent, 160) || null
      : (clipText(activation?.label || '', 160) || null),
    clicked: confirmation ? true : (Array.isArray(activation?.attempts) && activation.attempts.length > 0),
    attempts: Array.isArray(activation?.attempts) ? activation.attempts.map((item) => ({ ...item })) : [],
    stage,
    ...(confirmed ? { confirmedAt: at } : { failedAt: at })
  };
}
