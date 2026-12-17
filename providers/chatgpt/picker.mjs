import { CHATGPT_MODEL_INTENTS, normalizeChatGptModeIntent, normalizeChatGptModelIntent } from '../../chatgpt-mode-intent.mjs';
import { HOST_DOM_COLLECTION_HELPERS_JS, jitter, sleep } from './page.mjs';
import {
  CHATGPT_ANY_MODE_PATTERN,
  CHATGPT_ANY_MODEL_PATTERN,
  CHATGPT_MODE_INTENT_META,
  CHATGPT_MODE_PICKER_PRIMITIVES_JS,
  CHATGPT_MODEL_INTENT_META,
  CHATGPT_MODEL_PICKER_PRIMITIVES_JS,
  modeIntentLabelLooksUsable,
  modelIntentLabelLooksUsable,
  shouldTrackPendingModeTrigger,
  shouldTrackPendingModelTrigger
} from '../../chatgpt-ui-primitives.mjs';

function clipText(value, max = 240) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 3))}...`;
}

export function modeIntentClickAttempt(snap = {}) {
  return {
    action: String(snap?.action || 'none'),
    reason: clipText(snap?.reason || '', 160) || null,
    label: clipText(snap?.label || '', 160) || null,
    activeIntent: snap?.activeIntent ? String(snap.activeIntent) : null,
    menuOpen: typeof snap?.menuOpen === 'boolean' ? snap.menuOpen : null,
    at: new Date().toISOString()
  };
}

// What the picker showed at its last look, kept on a selection that failed:
// whether a menu was open, its text, and every list of controls it read.
function intentPickerLastState(activation = {}) {
  const state = {
    action: activation?.action ? String(activation.action) : null,
    menuOpen: typeof activation?.menuOpen === 'boolean' ? activation.menuOpen : null,
    menuText: clipText(activation?.menuText || '', 240) || null
  };
  for (const field of ['optionHints', 'composerHints', 'configureHints', 'versionDropdownHints']) {
    const labels = Array.isArray(activation?.[field]) ? activation[field].map((item) => clipText(item, 160)).filter(Boolean) : [];
    if (labels.length) state[field] = labels;
  }
  return state;
}

// The outcome fields of a selection's provenance record: confirmedAt when the
// selection held, else failedAt and the picker's last state.
function intentProvenanceOutcome(activation) {
  const at = new Date().toISOString();
  return activation?.active ? { confirmedAt: at } : { failedAt: at, lastState: intentPickerLastState(activation) };
}

export function buildModeIntentProvenance({ activation, modeIntent, stage = 'before_send' } = {}) {
  if (!activation?.targetIntent && !modeIntent) return null;
  return {
    requestedIntent: normalizeChatGptModeIntent(modeIntent || activation?.targetIntent, { fallback: null }),
    targetIntent: activation?.targetIntent ? String(activation.targetIntent) : null,
    activeIntent: activation?.activeIntent ? String(activation.activeIntent) : null,
    confirmed: !!activation?.active,
    reason: clipText(activation?.reason || '', 160) || null,
    label: clipText(activation?.label || '', 160) || null,
    clicked: Array.isArray(activation?.attempts) && activation.attempts.length > 0,
    attempts: Array.isArray(activation?.attempts) ? activation.attempts.map((item) => ({ ...item })) : [],
    evidenceKind: activation?.evidenceKind ? String(activation.evidenceKind) : null,
    powerMin: Number.isInteger(activation?.powerMin) ? activation.powerMin : null,
    powerMax: Number.isInteger(activation?.powerMax) ? activation.powerMax : null,
    powerIndex: Number.isInteger(activation?.powerIndex) ? activation.powerIndex : null,
    targetPowerIndex: Number.isInteger(activation?.targetPowerIndex) ? activation.targetPowerIndex : null,
    stage,
    ...intentProvenanceOutcome(activation)
  };
}

function modelIntentClickAttempt(snap = {}) {
  return {
    action: String(snap?.action || 'none'),
    reason: clipText(snap?.reason || '', 160) || null,
    label: clipText(snap?.label || '', 160) || null,
    activeIntent: snap?.activeIntent ? String(snap.activeIntent) : null,
    menuOpen: typeof snap?.menuOpen === 'boolean' ? snap.menuOpen : null,
    at: new Date().toISOString()
  };
}

export function buildModelIntentProvenance({ activation, modelIntent, stage = 'before_prompt' } = {}) {
  if (!activation?.targetIntent && !modelIntent) return null;
  return {
    requestedIntent: normalizeChatGptModelIntent(modelIntent || activation?.targetIntent, { fallback: null }),
    targetIntent: activation?.targetIntent ? String(activation.targetIntent) : null,
    activeIntent: activation?.activeIntent ? String(activation.activeIntent) : null,
    confirmed: !!activation?.active,
    reason: clipText(activation?.reason || '', 160) || null,
    label: clipText(activation?.label || '', 160) || null,
    clicked: Array.isArray(activation?.attempts) && activation.attempts.length > 0,
    attempts: Array.isArray(activation?.attempts) ? activation.attempts.map((item) => ({ ...item })) : [],
    stage,
    ...intentProvenanceOutcome(activation)
  };
}

function modeIntentActivationLooksTrusted(snap = {}) {
  if (!snap?.active) return true;
  return modeIntentLabelLooksUsable(snap.label, snap.targetIntent);
}

function modelIntentActivationLooksTrusted(snap = {}) {
  if (!snap?.active) return true;
  return modelIntentLabelLooksUsable(snap.label, snap.targetIntent);
}

export async function applyModelIntent(page, run, { modelIntent, timeoutMs = 20_000, focusPrompt } = {}) {
  const supplied = typeof modelIntent === 'string' ? modelIntent.trim() : '';
  const normalizedIntent = normalizeChatGptModelIntent(modelIntent, { fallback: null });
  // Nothing was asked for, so nothing had to be activated.
  if (!normalizedIntent && !supplied) {
    return { active: true, reason: 'model_intent_not_requested', targetIntent: null };
  }

  // A generation was asked for that this build cannot express -- an unknown
  // name, or a known one with no picker metadata. The caller reads this result
  // for provenance only and never gates the send on it, so reporting active
  // here sent the query on whatever the tab already had selected while
  // claiming a pin that never happened. Fail before send, as a failed
  // activation does.
  const meta = normalizedIntent ? CHATGPT_MODEL_INTENT_META[normalizedIntent] : null;
  if (!meta) {
    const err = new Error('model_intent_unsupported');
    err.data = {
      reason: normalizedIntent ? 'model_intent_metadata_missing' : 'model_intent_unrecognized',
      requestedIntent: supplied || null,
      targetIntent: normalizedIntent,
      supportedIntents: [...CHATGPT_MODEL_INTENTS]
    };
    throw err;
  }

  await focusPrompt({ clickPrompt: false });
  await run.progress({ phase: 'activating_model_intent', modelIntent: normalizedIntent });
  // Project option menus can remain open from previous scans; close them so
  // the composer model/mode picker can receive the next click.
  await page.trySendKey('Escape');
  await sleep(100);

  const buttonSel = JSON.stringify(page.selectors.chatModeButton || '');
  const menuSel = JSON.stringify(page.selectors.chatModeMenu || page.selectors.composerMenu || '');
  const optionSel = JSON.stringify(page.selectors.chatModeOption || '');
  const activeSel = JSON.stringify(page.selectors.chatModeActive || '');
  const promptSel = JSON.stringify(page.selectors.promptTextarea || '');
  const targetIntentSource = JSON.stringify(normalizedIntent);
  const targetPatternSource = JSON.stringify(meta.pattern);
  const anyModelPatternSource = JSON.stringify(CHATGPT_ANY_MODEL_PATTERN);
  const start = Date.now();
  let last = null;
  let lastClickAt = 0;
  const blockedTriggerSignatures = new Set();
  let pendingTriggerSignature = null;
  let configureClickCount = 0;
  let legacyModelsClickCount = 0;
  let modelVersionDropdownClickCount = 0;
  const attempts = [];

  while (Date.now() - start < timeoutMs) {
    run.throwIfStopRequested();
    const snap = await page.eval(`(() => {
        const targetIntent = ${targetIntentSource};
        const targetRe = new RegExp(${targetPatternSource}, 'i');
        const anyModelRe = new RegExp(${anyModelPatternSource}, 'i');
        const clickedRecently = ${Math.max(0, lastClickAt)} > 0 && (Date.now() - ${Math.max(0, lastClickAt)}) < 2_500;
        const blockedTriggerSignatures = new Set(${JSON.stringify([...blockedTriggerSignatures])});
        const configureClickCount = ${Math.max(0, configureClickCount)};
        const legacyModelsClickCount = ${Math.max(0, legacyModelsClickCount)};
        const modelVersionDropdownClickCount = ${Math.max(0, modelVersionDropdownClickCount)};
        ${HOST_DOM_COLLECTION_HELPERS_JS}
        ${CHATGPT_MODEL_PICKER_PRIMITIVES_JS}
        const labelOf = (n) =>
          [
            n?.getAttribute?.('aria-label') || '',
            n?.getAttribute?.('title') || '',
            n?.getAttribute?.('data-testid') || '',
            n?.textContent || ''
          ].join(' ').replace(/\\s+/g, ' ').trim().toLowerCase();
        const intentForLabel = (label) => modelPickerPrimitives.modelIntentForLabel(label);
        const isActive = (n) => {
          const ariaPressed = String(n?.getAttribute?.('aria-pressed') || '').trim().toLowerCase();
          const ariaChecked = String(n?.getAttribute?.('aria-checked') || '').trim().toLowerCase();
          const ariaSelected = String(n?.getAttribute?.('aria-selected') || '').trim().toLowerCase();
          const ariaCurrent = String(n?.getAttribute?.('aria-current') || '').trim().toLowerCase();
          const dataState = String(n?.getAttribute?.('data-state') || '').trim().toLowerCase();
          const classes = String(n?.className || '').trim().toLowerCase();
          return (
            ariaPressed === 'true' ||
            ariaChecked === 'true' ||
            ariaSelected === 'true' ||
            (ariaCurrent && ariaCurrent !== 'false') ||
            dataState === 'active' ||
            dataState === 'on' ||
            /\\bactive\\b|\\bselected\\b|\\bcurrent\\b/.test(classes)
          );
        };
        const rectOf = (n) => {
          const r = n.getBoundingClientRect();
          return { x: r.x, y: r.y, w: r.width, h: r.height };
        };
        const signatureOf = (rect, label) =>
          [
            Math.round(rect?.x || 0),
            Math.round(rect?.y || 0),
            Math.round(rect?.w || 0),
            Math.round(rect?.h || 0),
            String(label || '')
          ].join(':');
        const menuRoots = uniq([
          ...queryAll(${menuSel}),
          ...Array.from(document.querySelectorAll('[role="menu"], [role="listbox"], [data-radix-menu-content], [data-radix-select-content], [data-radix-popper-content-wrapper], [data-headlessui-state], [data-floating-ui-portal], [data-slot="popover-content"], [data-slot="dropdown-menu-content"], [popover], [role="dialog"], [role="alertdialog"]'))
        ]).filter(visible);
        const insideMenu = (node) => menuRoots.some((root) => root === node || root.contains(node));
        const promptCandidates = uniq([
          ...queryAll(${promptSel}),
          ...Array.from(document.querySelectorAll('main textarea, main [role="textbox"], main [contenteditable="true"], textarea, [role="textbox"], [contenteditable="true"]'))
        ]).filter(visible);
        const editable = (n) => {
          if (!n) return false;
          if (!visible(n)) return false;
          if (n.matches('textarea')) return !n.disabled && !n.readOnly;
          if (n.matches('input')) return !n.disabled && !n.readOnly && !/password|search|email|url|number|tel/i.test(String(n.type || 'text'));
          return !!n.isContentEditable || n.getAttribute('contenteditable') === 'true' || n.getAttribute('role') === 'textbox';
        };
        const scorePrompt = (n) => {
          const r = n.getBoundingClientRect();
          const label = [
            n.getAttribute('aria-label') || '',
            n.getAttribute('placeholder') || '',
            n.getAttribute('name') || '',
            n.getAttribute('id') || '',
            n.getAttribute('data-testid') || ''
          ].join(' ').toLowerCase();
          let s = 0;
          if (/prompt|message|ask|chat|query|input/.test(label)) s += 80;
          if (n.matches('textarea')) s += 50;
          if (n.isContentEditable || n.getAttribute('contenteditable') === 'true') s += 35;
          if (n.getAttribute('role') === 'textbox') s += 25;
          if (r.width >= 260 && r.height >= 26) s += 20;
          s += Math.min(180, Math.max(0, (r.width * r.height) / 2500));
          s += Math.max(0, r.y / 8);
          return s;
        };
        let prompt = null;
        let bestPromptScore = -Infinity;
        for (const n of promptCandidates) {
          if (!editable(n)) continue;
          const s = scorePrompt(n);
          if (s > bestPromptScore) {
            bestPromptScore = s;
            prompt = n;
          }
        }
        const composerRoot =
          prompt?.closest('form') ||
          prompt?.closest('[data-testid*="composer" i], [data-testid*="prompt" i], [data-testid*="chat-input" i], [aria-label*="message" i], [aria-label*="prompt" i]') ||
          prompt?.closest('main') ||
          document.body;
        const promptRect = prompt ? rectOf(prompt) : null;
        const composerRootIsBroad =
          !composerRoot ||
          composerRoot === document.body ||
          String(composerRoot.tagName || '').toLowerCase() === 'main';
        const isNearPrompt = (rect) => {
          if (!promptRect || !rect) return false;
          const cx = rect.x + rect.w / 2;
          const cy = rect.y + rect.h / 2;
          const pcx = promptRect.x + promptRect.w / 2;
          const pcy = promptRect.y + promptRect.h / 2;
          return Math.abs(cx - pcx) <= 640 && Math.abs(cy - pcy) <= 280;
        };
        const modelControlDescriptor = (node, label) => ({
          label,
          dataTestId: String(node?.getAttribute?.('data-testid') || '').toLowerCase(),
          aria: String(node?.getAttribute?.('aria-label') || '').toLowerCase(),
          title: String(node?.getAttribute?.('title') || '').toLowerCase(),
          composerNavigationTarget: String(node?.getAttribute?.('data-composer-navigation-target') || '').toLowerCase(),
          isButtonLike: !!node?.matches?.('button, [role="button"], [role="tab"], [aria-haspopup], summary')
        });
        const isHighConfidenceModelControl = (node, label) =>
          modelPickerPrimitives.isHighConfidenceModelControlDescriptor(modelControlDescriptor(node, label));
        const isProjectOptionsControl = (node, label) =>
          modelPickerPrimitives.isProjectOptionsControlDescriptor(modelControlDescriptor(node, label));
        const inModelControlRegion = (node, label, rect = null) => {
          const r = rect || rectOf(node);
          return (
            isHighConfidenceModelControl(node, label) ||
            isProjectOptionsControl(node, label) ||
            (!composerRootIsBroad && composerRoot.contains(node)) ||
            isNearPrompt(r)
          );
        };
        const explicitActiveNodes = uniq([
          ...queryAll(${activeSel}),
          ...Array.from(document.querySelectorAll('[aria-pressed="true"], [aria-checked="true"], [aria-selected="true"], [aria-current]:not([aria-current="false"]), [data-state="active"], [data-state="on"]'))
        ]).filter(visible);
        const isPromptOrWrapper = (node) => !node || editable(node) || (!!prompt && (node === prompt || prompt.contains?.(node) || node.contains?.(prompt)));
        const triggerPool = uniq([
          ...queryAll(${buttonSel}),
          ...Array.from((composerRoot || document).querySelectorAll('button, [role="button"], [role="tab"], [role="switch"], [aria-haspopup], [aria-expanded], [data-testid*="model" i], [data-testid*="mode" i], summary, [tabindex="0"]')),
          ...Array.from(document.querySelectorAll('button, [role="button"], [role="tab"], [role="switch"], [aria-haspopup], [aria-expanded], [data-testid*="model" i], [data-testid*="mode" i], summary, [tabindex="0"]'))
        ]).filter((n) => visible(n) && !insideMenu(n) && !isPromptOrWrapper(n));
        const activeModel = uniq([...explicitActiveNodes, ...triggerPool])
          .map((n) => ({ node: n, label: labelOf(n), intent: intentForLabel(labelOf(n)), rect: rectOf(n), active: isActive(n) }))
          .find((item) =>
            item.intent === targetIntent &&
            inModelControlRegion(item.node, item.label, item.rect) &&
            (item.active || isHighConfidenceModelControl(item.node, item.label))
          ) || null;
        if (activeModel) {
          return {
            active: true,
            action: 'none',
            reason: 'model_already_active',
            targetIntent,
            activeIntent: activeModel.intent,
            label: activeModel.label || null
          };
        }
        const optionPool = uniq([
          ...queryAll(${optionSel}),
          ...menuRoots.flatMap((root) => Array.from(root.querySelectorAll('*'))),
          ...Array.from(document.querySelectorAll('button, a, [role="button"], [role="link"], [role="menuitem"], [role="menuitemradio"], [role="option"], [role="tab"], [role="switch"], [role="radio"], [aria-checked], [data-state]'))
        ]).filter((n) => visible(n) && !menuRoots.includes(n));
        const menuText = menuRoots
          .map((root) => String(root?.innerText || '').replace(/\\s+/g, ' ').trim())
          .filter(Boolean)
          .join(' | ')
          .slice(0, 240);
        const optionHints = optionPool
          .map((n) => labelOf(n))
          .filter(Boolean)
          .filter((label, index, arr) => arr.indexOf(label) === index)
          .slice(0, 30);

        const triggerCandidates = triggerPool
          .map((node) => {
            const label = labelOf(node);
            const intent = intentForLabel(label);
            const rect = rectOf(node);
            const area = Math.max(0, rect.w) * Math.max(0, rect.h);
            const highConfidence = isHighConfidenceModelControl(node, label);
            const projectOptions = isProjectOptionsControl(node, label);
            const modelRegion = inModelControlRegion(node, label, rect);
            const score = modelPickerPrimitives.scoreModelTriggerCandidate({
              label,
              intent,
              targetIntent,
              highConfidence,
              projectOptions,
              modelRegion,
              anyModelMatches: anyModelRe.test(label),
              targetMatches: targetRe.test(label),
              modelKeyword: /\\bmodel\\b|\\bgpt\\b|\\b5\\.[45]\\b/.test(label),
              menuOpen: menuRoots.length > 0,
              hasDataTestId: !!String(node?.getAttribute?.('data-testid') || '').trim(),
              inComposer: !!(composerRoot && composerRoot.contains(node)),
              area,
              width: rect.w,
              height: rect.h
            });
            return { node, label, intent, score, active: isActive(node), rect, signature: signatureOf(rect, label), modelRegion, highConfidence, projectOptions };
          })
          .filter((item) => !blockedTriggerSignatures.has(item.signature))
          .filter((item) => item.score >= 0)
          .sort((a, b) => b.score - a.score);
        const activeTrigger = triggerCandidates.find((item) => item.intent === targetIntent && (item.active || item.highConfidence)) || null;
        if (activeTrigger) {
          return {
            active: true,
            action: 'none',
            reason: clickedRecently ? 'model_latched_after_click' : 'model_already_active',
            targetIntent,
            activeIntent: activeTrigger.intent,
            label: activeTrigger.label || null
          };
        }

        const optionCandidates = optionPool
          .map((node) => {
            const label = labelOf(node);
            const intent = intentForLabel(label);
            const rect = rectOf(node);
            const area = Math.max(0, rect.w) * Math.max(0, rect.h);
            const optionInsideMenu = menuRoots.some((root) => root === node || root.contains(node));
            const ariaChecked =
              String(node?.getAttribute?.('aria-checked') || '').trim().toLowerCase() === 'true' ||
              modelPickerPrimitives.modelOptionLabelLooksSelected(label);
            const active = isActive(node);
            const score = modelPickerPrimitives.scoreModelOptionCandidate({
              label,
              intent,
              targetIntent,
              optionInsideMenu,
              ariaChecked,
              active,
              area,
              width: rect.w,
              height: rect.h
            });
            return { node, label, intent, score, rect, optionInsideMenu, active, ariaChecked };
          })
          .filter((item) => item.score >= 0 && item.optionInsideMenu)
          .sort((a, b) => b.score - a.score);
        const targetOption = optionCandidates[0] || null;
        if (targetOption && (targetOption.active || targetOption.ariaChecked)) {
          return {
            active: true,
            action: 'none',
            reason: clickedRecently ? 'model_option_latched_after_click' : 'model_option_already_active',
            targetIntent,
            activeIntent: targetOption.intent,
            label: targetOption.label || null
          };
        }
        if (targetOption && menuRoots.length) {
          return {
            active: false,
            action: 'pointer_option',
            reason: 'clicked_model_option',
            targetIntent,
            activeIntent: activeTrigger?.intent || null,
            label: targetOption.label || null,
            rect: targetOption.rect,
            menuOpen: true,
            menuText,
            optionHints
          };
        }

        const modeOnlyPickerOpen = menuRoots.length && modelPickerPrimitives.isModeOnlyModelPickerState({ menuText, optionHints });
        if (clickedRecently && (configureClickCount > 0 || legacyModelsClickCount > 0 || modelVersionDropdownClickCount > 0)) {
          return {
            active: false,
            action: 'none',
            reason: 'waiting_after_model_picker_branch',
            targetIntent,
            activeIntent: activeTrigger?.intent || null,
            menuOpen: menuRoots.length > 0,
            menuText,
            optionHints
          };
        }
        const configureItems = optionPool
          .map((node) => {
            const label = labelOf(node);
            const rect = rectOf(node);
            const area = Math.max(0, rect.w) * Math.max(0, rect.h);
            const optionInsideMenu = menuRoots.some((root) => root === node || root.contains(node));
            const isButtonLike = !!node?.matches?.('button, a, [role="button"], [role="link"], [role="menuitem"], [role="menuitemradio"], [role="option"], [role="tab"], [role="switch"], [role="radio"], [aria-haspopup], [aria-expanded], summary, label');
            const highConfidenceConfigure = /model-configure-modal/.test(label) || /^configure(?:\\.{3}|…)?$/.test(label);
            const score = modelPickerPrimitives.scoreModelConfigureCandidate({
              label,
              optionInsideMenu,
              isButtonLike,
              highConfidenceConfigure,
              area,
              width: rect.w,
              height: rect.h
            });
            return { node, label, score, rect, optionInsideMenu, highConfidenceConfigure };
          });
        const configureCandidates = configureItems
          .filter((item) => item.score >= 0 && (item.optionInsideMenu || item.highConfidenceConfigure))
          .sort((a, b) => b.score - a.score);
        const configureOption = configureCandidates[0] || null;
        if (modeOnlyPickerOpen && configureClickCount < 3 && configureOption) {
          return {
            active: false,
            action: 'pointer_configure',
            reason: 'clicked_model_configure',
            targetIntent,
            activeIntent: activeTrigger?.intent || null,
            label: configureOption.label || null,
            rect: configureOption.rect,
            menuOpen: true,
            menuText,
            optionHints
          };
        }

        const legacyCandidates = optionPool
          .map((node) => {
            const label = labelOf(node);
            const rect = rectOf(node);
            const area = Math.max(0, rect.w) * Math.max(0, rect.h);
            const optionInsideMenu = menuRoots.some((root) => root === node || root.contains(node));
            const isButtonLike = !!node?.matches?.('button, a, [role="button"], [role="link"], [role="menuitem"], [role="menuitemradio"], [role="option"], [role="tab"], [role="switch"], [role="radio"], [aria-haspopup], [aria-expanded], summary, label');
            const ariaExpanded = String(node?.getAttribute?.('aria-expanded') || '').trim().toLowerCase();
            const score = modelPickerPrimitives.scoreModelLegacyModelsCandidate({
              label,
              optionInsideMenu,
              isButtonLike,
              ariaExpanded,
              active: isActive(node),
              area,
              width: rect.w,
              height: rect.h
            });
            return { node, label, score, rect, optionInsideMenu };
          })
          .filter((item) => item.score >= 0 && item.optionInsideMenu)
          .sort((a, b) => b.score - a.score);
        const legacyOption = legacyCandidates[0] || null;
        if (menuRoots.length && legacyModelsClickCount < 3 && legacyOption) {
          return {
            active: false,
            action: 'pointer_legacy_models',
            reason: 'clicked_legacy_models',
            targetIntent,
            activeIntent: activeTrigger?.intent || null,
            label: legacyOption.label || null,
            rect: legacyOption.rect,
            menuOpen: true,
            menuText,
            optionHints
          };
        }
        const modelGenerationPickerOpen = menuRoots.length && modelPickerPrimitives.isModelGenerationPickerState({ menuText, optionHints });
        const versionDropdownItems = optionPool
          .map((node) => {
            const label = labelOf(node);
            const rect = rectOf(node);
            const area = Math.max(0, rect.w) * Math.max(0, rect.h);
            const optionInsideMenu = menuRoots.some((root) => root === node || root.contains(node));
            const isButtonLike = !!node?.matches?.('button, a, [role="button"], [role="link"], [role="combobox"], [aria-haspopup], [aria-expanded], [tabindex="0"], summary, label');
            const ariaExpanded = String(node?.getAttribute?.('aria-expanded') || '').trim().toLowerCase();
            const active = isActive(node);
            const score = modelPickerPrimitives.scoreModelVersionDropdownCandidate({
              label,
              optionInsideMenu,
              isButtonLike,
              ariaExpanded,
              active,
              area,
              width: rect.w,
              height: rect.h
            });
            return { node, label, score, rect, optionInsideMenu, isButtonLike, ariaExpanded, active };
          });
        const versionDropdownCandidates = versionDropdownItems
          .filter((item) => item.score >= 0 && item.optionInsideMenu)
          .sort((a, b) => b.score - a.score);
        const versionDropdown = versionDropdownCandidates[0] || null;
        if (modelGenerationPickerOpen && modelVersionDropdownClickCount < 3 && versionDropdown) {
          return {
            active: false,
            action: 'pointer_model_version_dropdown',
            reason: 'clicked_model_version_dropdown',
            targetIntent,
            activeIntent: activeTrigger?.intent || null,
            label: versionDropdown.label || null,
            rect: versionDropdown.rect,
            menuOpen: true,
            menuText,
            optionHints
          };
        }
        if ((configureClickCount > 0 || legacyModelsClickCount > 0 || modelVersionDropdownClickCount > 0) && modelGenerationPickerOpen) {
          const versionDropdownHints = versionDropdownItems
            .filter((item) => /latest|model|5\.[245]|o3/.test(item.label))
            .map((item) => [
              item.score,
              item.optionInsideMenu ? 'in' : 'out',
              item.isButtonLike ? 'btn' : 'plain',
              item.active ? 'active' : 'idle',
              item.ariaExpanded || 'closed',
              String(Math.round(item.rect?.w || 0)) + 'x' + String(Math.round(item.rect?.h || 0)),
              item.label
            ].join(':'))
            .slice(0, 8);
          return {
            active: false,
            action: 'unavailable',
            reason: 'target_model_not_listed',
            targetIntent,
            activeIntent: activeTrigger?.intent || null,
            menuOpen: true,
            menuText,
            optionHints,
            versionDropdownHints
          };
        }
        if (modeOnlyPickerOpen) {
          const configureHints = configureItems
            .filter((item) => /configure/.test(item.label))
            .map((item) => [
              item.score,
              item.optionInsideMenu ? 'in' : 'out',
              item.highConfidenceConfigure ? 'hi' : 'lo',
              String(Math.round(item.rect?.w || 0)) + 'x' + String(Math.round(item.rect?.h || 0)),
              item.label
            ].join(':'))
            .slice(0, 8);
          return {
            active: false,
            action: 'unavailable',
            reason: 'model_generation_picker_unavailable',
            targetIntent,
            activeIntent: activeTrigger?.intent || null,
            menuOpen: true,
            menuText,
            optionHints,
            configureHints
          };
        }

        const trigger = triggerCandidates[0] || null;
        if (trigger) {
          return {
            active: false,
            action: 'pointer_trigger',
            reason: 'clicked_model_trigger',
            targetIntent,
            activeIntent: activeTrigger?.intent || null,
            label: trigger.label || null,
            rect: trigger.rect,
            signature: trigger.signature,
            menuOpen: menuRoots.length > 0,
            menuText,
            optionHints
          };
        }

        const composerHints = triggerPool
          .map((n) => labelOf(n))
          .filter(Boolean)
          .filter((label, index, arr) => arr.indexOf(label) === index)
          .slice(0, 12);
        return {
          active: false,
          action: 'none',
          reason: 'model_controls_not_found',
          targetIntent,
          activeIntent: activeTrigger?.intent || null,
          menuOpen: menuRoots.length > 0,
          menuText,
          optionHints,
          composerHints
        };
      })()`);
    last = snap;
    if (pendingTriggerSignature && snap?.action === 'pointer_trigger' && !snap?.menuOpen && snap?.signature === pendingTriggerSignature) {
      blockedTriggerSignatures.add(pendingTriggerSignature);
      pendingTriggerSignature = null;
      await sleep(200);
      continue;
    }
    if (pendingTriggerSignature && (snap?.menuOpen || snap?.signature !== pendingTriggerSignature || snap?.action !== 'pointer_trigger')) {
      pendingTriggerSignature = null;
    }
    if (snap?.active) {
      const activation = { ...snap, clicked: attempts.length > 0, attempts: attempts.map((item) => ({ ...item })) };
      if (modelIntentActivationLooksTrusted(activation)) {
        // The Configure/Intelligence surface can remain open after model selection.
        // Close any nested picker/modal before prompt staging begins.
        await page.trySendKey('Escape');
        await sleep(120);
        await page.trySendKey('Escape');
        await sleep(120);
        return activation;
      }
      last = {
        ...activation,
        active: false,
        reason: 'model_activation_untrusted',
        untrustedReason: activation.reason || null
      };
      await sleep(250);
      continue;
    }
    if (snap?.action === 'unavailable') {
      last = snap;
      break;
    }
    if (
      (
        snap?.action === 'pointer_trigger' ||
        snap?.action === 'pointer_option' ||
        snap?.action === 'pointer_configure' ||
        snap?.action === 'pointer_legacy_models' ||
        snap?.action === 'pointer_model_version_dropdown'
      ) &&
      snap?.rect?.w > 0 &&
      snap?.rect?.h > 0
    ) {
      attempts.push(modelIntentClickAttempt(snap));
      const cx = Math.round(snap.rect.x + Math.max(6, Math.min(snap.rect.w - 6, snap.rect.w / 2)));
      const cy = Math.round(snap.rect.y + Math.max(6, Math.min(snap.rect.h - 6, snap.rect.h / 2)));
      await page.clickAt(cx, cy, null, { throwIfStopRequested: () => run.throwIfStopRequested() });
      if (snap.action === 'pointer_configure') configureClickCount += 1;
      if (snap.action === 'pointer_legacy_models') legacyModelsClickCount += 1;
      if (snap.action === 'pointer_model_version_dropdown') modelVersionDropdownClickCount += 1;
      if (shouldTrackPendingModelTrigger(snap)) pendingTriggerSignature = snap.signature;
      lastClickAt = Date.now();
      await sleep(450);
      continue;
    }
    await sleep(250);
  }

  const err = new Error('model_intent_activation_failed');
  const reason = clipText(last?.reason || 'model_activation_timeout', 160) || 'model_activation_timeout';
  err.data = {
    reason,
    targetIntent: normalizedIntent,
    attempts: attempts.map((item) => ({ ...item })),
    state: last || null,
    stage: 'before_send',
    modelIntentProvenance: buildModelIntentProvenance({
      activation: { ...(last || {}), active: false, targetIntent: normalizedIntent, reason, attempts },
      stage: 'before_prompt'
    })
  };
  throw err;
}

export async function applyModeIntent(page, run, { modeIntent, timeoutMs = 20_000, focusPrompt } = {}) {
  const normalizedIntent = normalizeChatGptModeIntent(modeIntent, { fallback: null });
  if (!normalizedIntent) return { active: true, reason: 'mode_intent_not_requested', targetIntent: null };

  const meta = CHATGPT_MODE_INTENT_META[normalizedIntent];
  if (!meta) return { active: true, reason: 'mode_intent_unsupported', targetIntent: normalizedIntent };

  await focusPrompt({ clickPrompt: false });
  await run.progress({ phase: 'activating_mode_intent', modeIntent: normalizedIntent });

  const buttonSel = JSON.stringify(page.selectors.chatModeButton || '');
  const menuSel = JSON.stringify(page.selectors.chatModeMenu || page.selectors.composerMenu || '');
  const optionSel = JSON.stringify(page.selectors.chatModeOption || '');
  const activeSel = JSON.stringify(page.selectors.chatModeActive || '');
  const promptSel = JSON.stringify(page.selectors.promptTextarea || '');
  const targetIntentSource = JSON.stringify(normalizedIntent);
  const targetPatternSource = JSON.stringify(meta.pattern);
  const anyModePatternSource = JSON.stringify(CHATGPT_ANY_MODE_PATTERN);
  const start = Date.now();
  let last = null;
  let lastClickAt = 0;
  const blockedTriggerSignatures = new Set();
  let pendingTriggerSignature = null;
  let ineffectiveOptionKey = null;
  let ineffectiveOptionClicks = 0;
  let dismissedMenuAfterIneffectiveClicks = false;
  let ineffectivePowerKey = null;
  let ineffectivePowerClicks = 0;
  let powerPathDismissed = false;
  const attempts = [];

  while (Date.now() - start < timeoutMs) {
    run.throwIfStopRequested();
    const snap = await page.eval(`(() => {
        const targetIntent = ${targetIntentSource};
        const targetRe = new RegExp(${targetPatternSource}, 'i');
        const anyModeRe = new RegExp(${anyModePatternSource}, 'i');
        const clickedRecently = ${Math.max(0, lastClickAt)} > 0 && (Date.now() - ${Math.max(0, lastClickAt)}) < 2_500;
        // Once the slider has proven unmovable, the power branch yields to the
        // menu-option path instead of monopolizing the activation loop.
        const powerPathDismissed = ${powerPathDismissed};
        const blockedTriggerSignatures = new Set(${JSON.stringify([...blockedTriggerSignatures])});
        ${HOST_DOM_COLLECTION_HELPERS_JS}
        ${CHATGPT_MODE_PICKER_PRIMITIVES_JS}
        const labelOf = (n) =>
          [
            n?.getAttribute?.('aria-label') || '',
            n?.getAttribute?.('title') || '',
            n?.getAttribute?.('data-testid') || '',
            n?.textContent || ''
          ].join(' ').replace(/\\s+/g, ' ').trim().toLowerCase();
        const intentForLabel = (label) => modePickerPrimitives.modeIntentForLabel(label);
        const isActive = (n) => {
          const ariaPressed = String(n?.getAttribute?.('aria-pressed') || '').trim().toLowerCase();
          const ariaChecked = String(n?.getAttribute?.('aria-checked') || '').trim().toLowerCase();
          const ariaSelected = String(n?.getAttribute?.('aria-selected') || '').trim().toLowerCase();
          const ariaCurrent = String(n?.getAttribute?.('aria-current') || '').trim().toLowerCase();
          const dataState = String(n?.getAttribute?.('data-state') || '').trim().toLowerCase();
          const classes = String(n?.className || '').trim().toLowerCase();
          return (
            ariaPressed === 'true' ||
            ariaChecked === 'true' ||
            ariaSelected === 'true' ||
            (ariaCurrent && ariaCurrent !== 'false') ||
            dataState === 'active' ||
            dataState === 'on' ||
            /\\bactive\\b|\\bselected\\b|\\bcurrent\\b/.test(classes)
          );
        };
        const rectOf = (n) => {
          const r = n.getBoundingClientRect();
          return { x: r.x, y: r.y, w: r.width, h: r.height };
        };
        const signatureOf = (rect, label) =>
          [
            Math.round(rect?.x || 0),
            Math.round(rect?.y || 0),
            Math.round(rect?.w || 0),
            Math.round(rect?.h || 0),
            String(label || '')
          ].join(':');
        const menuRoots = uniq([
          ...queryAll(${menuSel}),
          ...Array.from(document.querySelectorAll('[role="menu"], [role="listbox"], [data-radix-menu-content], [data-radix-select-content], [data-radix-popper-content-wrapper], [data-headlessui-state], [data-floating-ui-portal], [data-slot="popover-content"], [data-slot="dropdown-menu-content"], [popover], [role="dialog"], [role="alertdialog"]'))
        ]).filter(visible);
        const insideMenu = (node) => menuRoots.some((root) => root === node || root.contains(node));
        const promptCandidates = uniq([
          ...queryAll(${promptSel}),
          ...Array.from(document.querySelectorAll('main textarea, main [role="textbox"], main [contenteditable="true"], textarea, [role="textbox"], [contenteditable="true"]'))
        ]).filter(visible);
        const editable = (n) => {
          if (!n) return false;
          if (!visible(n)) return false;
          if (n.matches('textarea')) return !n.disabled && !n.readOnly;
          if (n.matches('input')) return !n.disabled && !n.readOnly && !/password|search|email|url|number|tel/i.test(String(n.type || 'text'));
          return !!n.isContentEditable || n.getAttribute('contenteditable') === 'true' || n.getAttribute('role') === 'textbox';
        };
        const scorePrompt = (n) => {
          const r = n.getBoundingClientRect();
          const label = [
            n.getAttribute('aria-label') || '',
            n.getAttribute('placeholder') || '',
            n.getAttribute('name') || '',
            n.getAttribute('id') || '',
            n.getAttribute('data-testid') || ''
          ].join(' ').toLowerCase();
          let s = 0;
          if (/prompt|message|ask|chat|query|input/.test(label)) s += 80;
          if (n.matches('textarea')) s += 50;
          if (n.isContentEditable || n.getAttribute('contenteditable') === 'true') s += 35;
          if (n.getAttribute('role') === 'textbox') s += 25;
          if (r.width >= 260 && r.height >= 26) s += 20;
          s += Math.min(180, Math.max(0, (r.width * r.height) / 2500));
          s += Math.max(0, r.y / 8);
          return s;
        };
        let prompt = null;
        let bestPromptScore = -Infinity;
        for (const n of promptCandidates) {
          if (!editable(n)) continue;
          const s = scorePrompt(n);
          if (s > bestPromptScore) {
            bestPromptScore = s;
            prompt = n;
          }
        }
        const composerRoot =
          prompt?.closest('form') ||
          prompt?.closest('[data-testid*="composer" i], [data-testid*="prompt" i], [data-testid*="chat-input" i], [aria-label*="message" i], [aria-label*="prompt" i]') ||
          prompt?.closest('main') ||
          document.body;
        const promptRect = prompt ? rectOf(prompt) : null;
        const composerRootIsBroad =
          !composerRoot ||
          composerRoot === document.body ||
          String(composerRoot.tagName || '').toLowerCase() === 'main';
        const isNearPrompt = (rect) => {
          if (!promptRect || !rect) return false;
          const cx = rect.x + rect.w / 2;
          const cy = rect.y + rect.h / 2;
          const pcx = promptRect.x + promptRect.w / 2;
          const pcy = promptRect.y + promptRect.h / 2;
          return Math.abs(cx - pcx) <= 640 && Math.abs(cy - pcy) <= 280;
        };
        const modeControlDescriptor = (node, label) => ({
          label,
          dataTestId: String(node?.getAttribute?.('data-testid') || '').toLowerCase(),
          aria: String(node?.getAttribute?.('aria-label') || '').toLowerCase(),
          title: String(node?.getAttribute?.('title') || '').toLowerCase(),
          composerNavigationTarget: String(node?.getAttribute?.('data-composer-navigation-target') || '').toLowerCase()
        });
        const isHighConfidenceModeControl = (node, label) =>
          modePickerPrimitives.isHighConfidenceModeControlDescriptor(modeControlDescriptor(node, label));
        const inModeControlRegion = (node, label, rect = null) => {
          const r = rect || rectOf(node);
          return (
            isHighConfidenceModeControl(node, label) ||
            (!composerRootIsBroad && composerRoot.contains(node)) ||
            isNearPrompt(r)
          );
        };
        const explicitActiveNodes = uniq(queryAll(${activeSel})).filter(visible);
        const explicitActive = explicitActiveNodes
          .map((n) => ({ node: n, label: labelOf(n), intent: intentForLabel(labelOf(n)), rect: rectOf(n) }))
          .find((item) => item.intent === targetIntent && inModeControlRegion(item.node, item.label, item.rect)) || null;
        if (explicitActive) {
          return {
            active: true,
            action: 'none',
            reason: 'mode_already_active',
            targetIntent,
            activeIntent: explicitActive.intent,
            label: explicitActive.label || null
          };
        }
        const isPromptOrWrapper = (node) => !node || editable(node) || (!!prompt && (node === prompt || prompt.contains?.(node) || node.contains?.(prompt)));
        const insideMenuCheckbox = (node) => {
          for (let cur = node; cur; cur = cur.parentElement || cur.parent) {
            if (String(cur.getAttribute?.('role') || '').trim().toLowerCase() === 'menuitemcheckbox') return true;
          }
          return false;
        };
        const triggerPool = uniq([
          ...queryAll(${buttonSel}),
          ...Array.from((composerRoot || document).querySelectorAll('button, [role="button"], [role="tab"], [role="switch"], [aria-haspopup], [aria-expanded], [data-testid*="model" i], [data-testid*="mode" i], summary, [tabindex="0"]')),
          ...Array.from(document.querySelectorAll('button, [role="button"], [role="tab"], [role="switch"], [aria-haspopup], [aria-expanded], [data-testid*="model" i], [data-testid*="mode" i], summary, [tabindex="0"]'))
        ]).filter((n) => visible(n) && !insideMenu(n) && !isPromptOrWrapper(n));
        const optionPool = uniq([
          ...queryAll(${optionSel}),
          ...menuRoots.flatMap((root) => Array.from(root.querySelectorAll('button, [role="button"], [role="menuitem"], [role="menuitemradio"], [role="option"], [role="tab"], [role="switch"], [role="radio"], [aria-checked], [data-state], label, li, div, span'))),
          ...Array.from(document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="menuitemradio"], [role="option"], [role="tab"], [role="switch"], [role="radio"], [aria-checked], [data-state]'))
        ]).filter((n) => visible(n) && !menuRoots.includes(n) && !insideMenuCheckbox(n));
        const menuText = menuRoots
          .map((root) => String(root?.innerText || '').replace(/\\s+/g, ' ').trim())
          .filter(Boolean)
          .join(' | ')
          .slice(0, 240);
        const optionHints = optionPool
          .map((n) => labelOf(n))
          .filter(Boolean)
          .filter((label, index, arr) => arr.indexOf(label) === index)
          .slice(0, 12);

        const triggerCandidates = triggerPool
          .map((node) => {
            const label = labelOf(node);
            const intent = intentForLabel(label);
            const rect = rectOf(node);
            const area = Math.max(0, rect.w) * Math.max(0, rect.h);
            const highConfidence = isHighConfidenceModeControl(node, label);
            const modeRegion = inModeControlRegion(node, label, rect);
            let promptProximityBoost = 0;
            if (promptRect) {
              const cx = rect.x + rect.w / 2;
              const cy = rect.y + rect.h / 2;
              const dx = Math.abs(cx - (promptRect.x + promptRect.w / 2));
              const dy = Math.abs(cy - (promptRect.y + promptRect.h / 2));
              promptProximityBoost = Math.max(0, 180 - dx / 8 - dy / 5);
            }
            const score = modePickerPrimitives.scoreModeTriggerCandidate({
              label,
              intent,
              targetIntent,
              active: isActive(node),
              highConfidence,
              modeRegion,
              anyModeMatches: anyModeRe.test(label),
              targetMatches: targetRe.test(label),
              modeKeyword: /\\bmode\\b|\\bmodel\\b|\\breason\\b|\\bthink\\b/.test(label),
              hasDataTestId: !!String(node?.getAttribute?.('data-testid') || '').trim(),
              inComposer: !!(composerRoot && composerRoot.contains(node)),
              promptProximityBoost,
              area,
              width: rect.w,
              height: rect.h,
              y: rect.y
            });
            return { node, label, intent, score, active: isActive(node), rect, signature: signatureOf(rect, label), modeRegion, highConfidence, promptProximityBoost };
          })
          .filter((item) => !blockedTriggerSignatures.has(item.signature))
          .filter((item) => item.score >= 0)
          .sort((a, b) => b.score - a.score);
        const ariaActiveTrigger = triggerCandidates.find((item) => item.active && item.intent) || null;
        const confirmedTargetTrigger = triggerCandidates.find((item) =>
          modePickerPrimitives.modeTriggerConfirmsActive({
            label: item.label,
            intent: item.intent,
            targetIntent,
            active: item.active,
            highConfidence: item.highConfidence,
            modeRegion: item.modeRegion,
            inComposer: !!(composerRoot && composerRoot.contains(item.node)),
            promptProximityBoost: item.promptProximityBoost,
            menuOpen: menuRoots.length > 0
          })
        ) || null;
        if (confirmedTargetTrigger) {
          return {
            active: true,
            action: 'none',
            reason: confirmedTargetTrigger.active ? 'mode_already_active' : 'mode_visible_trigger_active',
            targetIntent,
            activeIntent: confirmedTargetTrigger.intent,
            label: confirmedTargetTrigger.label || null
          };
        }

        const powerControl = menuRoots
          .flatMap((root) => Array.from(root.querySelectorAll('[role="menuitem"][aria-label="Power"]')))
          .find(visible) || null;
        const legacyPowerThumb = powerControl?.querySelector('[data-model-reasoning-effort-slider] [role="slider"][aria-valuenow]') || null;
        // The effort slider has shipped under more than one wrapper; any in-menu
        // slider carrying the full integer min/max/now triple is located here.
        const genericPowerThumb = legacyPowerThumb
          ? null
          : menuRoots
              .flatMap((root) => Array.from(root.querySelectorAll('[role="slider"][aria-valuenow]')))
              .find((n) =>
                visible(n) &&
                modePickerPrimitives.parseModePowerInteger(n.getAttribute('aria-valuemin')) !== null &&
                modePickerPrimitives.parseModePowerInteger(n.getAttribute('aria-valuemax')) !== null &&
                modePickerPrimitives.parseModePowerInteger(n.getAttribute('aria-valuenow')) !== null
              ) || null;
        const powerThumb = legacyPowerThumb || genericPowerThumb;
        const legacyPowerTrack = powerControl?.querySelector('[data-model-reasoning-effort-slider] > [data-orientation="horizontal"]') || null;
        const genericPowerTrack = genericPowerThumb
          ? modePickerPrimitives.modePowerTrack(genericPowerThumb, powerControl)
          : null;
        const powerTrack = legacyPowerTrack || (genericPowerTrack && visible(genericPowerTrack) ? genericPowerTrack : null);
        const powerMin = modePickerPrimitives.parseModePowerInteger(powerThumb?.getAttribute?.('aria-valuemin'));
        const powerMax = modePickerPrimitives.parseModePowerInteger(powerThumb?.getAttribute?.('aria-valuemax'));
        const powerIndex = modePickerPrimitives.parseModePowerInteger(powerThumb?.getAttribute?.('aria-valuenow'));
        const targetPowerIndex = modePickerPrimitives.modePowerTargetIndex({ intent: targetIntent, max: powerMax });
        // The status line the Power row points to with aria-describedby names
        // the level ("Pro, 6 of 6. Consumes usage faster", live 2026-12-14).
        const powerStatus = [powerControl, powerThumb]
          .flatMap((n) => String(n?.getAttribute?.('aria-describedby') || '').split(/\\s+/))
          .filter(Boolean)
          .map((id) => modePickerPrimitives.modePowerLevelFromStatus(document.getElementById(id)?.textContent))
          .find(Boolean) || null;
        if (
          !powerPathDismissed &&
          (powerControl || genericPowerThumb) &&
          powerTrack &&
          visible(powerTrack) &&
          modePickerPrimitives.modePowerScaleLooksSupported({ min: powerMin, max: powerMax, current: powerIndex }) &&
          Number.isInteger(targetPowerIndex) &&
          // A slider is moved only when its status line names its levels.
          powerStatus &&
          powerStatus.count === powerMax + 1
        ) {
          // The name counts only when its place agrees with the thumb, so a
          // status that lags a move names no level. The name alone confirms a
          // level, wherever it sits: the six-level slider has two levels named
          // Medium, and either is thinking, as the closed model button's label
          // already reads them.
          const powerLabel = powerStatus.position === powerIndex + 1 ? powerStatus.label : null;
          const currentPowerIntent = powerLabel ? modePickerPrimitives.modeIntentForLabel(powerLabel) : null;
          if (currentPowerIntent === targetIntent) {
            return {
              active: true,
              action: 'none',
              reason: 'mode_power_active',
              targetIntent,
              activeIntent: currentPowerIntent,
              label: powerLabel,
              evidenceKind: 'supported_power_slider',
              menuOpen: true,
              powerMin,
              powerMax,
              powerIndex,
              targetPowerIndex
            };
          }
          if (powerIndex === targetPowerIndex) {
            // The aimed level does not carry the target's name: read again
            // rather than click, and fail with what the status line showed.
            // Once the name agrees with the thumb and no click is recent, more
            // reads cannot change it (settled).
            return {
              active: false,
              action: 'none',
              reason: 'mode_power_level_unconfirmed',
              targetIntent,
              activeIntent: currentPowerIntent,
              label: powerLabel || powerStatus.label + ', ' + powerStatus.position + ' of ' + powerStatus.count,
              settled: !!powerLabel && !clickedRecently,
              menuOpen: true,
              powerMin,
              powerMax,
              powerIndex,
              targetPowerIndex
            };
          }

          const trackRect = rectOf(powerTrack);
          const trackInset = Math.min(14, Math.max(0, trackRect.w / 4));
          const targetX = trackRect.x + trackInset + (targetPowerIndex / powerMax) * Math.max(0, trackRect.w - 2 * trackInset);
          const targetY = trackRect.y + trackRect.h / 2;
          const thumbRect = rectOf(powerThumb);
          return {
            active: false,
            action: 'pointer_power',
            reason: 'clicked_mode_power',
            targetIntent,
            activeIntent: currentPowerIntent,
            label: powerLabel,
            rect: { x: targetX - 6, y: targetY - 6, w: 12, h: 12 },
            thumbRect: { x: thumbRect.x, y: thumbRect.y, w: thumbRect.w, h: thumbRect.h },
            trackRect: { x: trackRect.x, y: trackRect.y, w: trackRect.w, h: trackRect.h },
            menuOpen: true,
            powerIndex,
            powerMin,
            powerMax,
            targetPowerIndex
          };
        }
        if (clickedRecently && !menuRoots.length) {
          const targetTrigger = triggerCandidates.find((item) => item.intent === targetIntent) || null;
          if (targetTrigger) {
            return {
              active: true,
              action: 'none',
              reason: 'mode_latched_after_click',
              targetIntent,
              activeIntent: targetTrigger.intent,
              label: targetTrigger.label || null
            };
          }
        }

        const optionCandidates = optionPool
          .map((node) => {
            const label = labelOf(node);
            const intent = intentForLabel(label);
            const rect = rectOf(node);
            const area = Math.max(0, rect.w) * Math.max(0, rect.h);
            const optionInsideMenu = menuRoots.some((root) => root === node || root.contains(node));
            const ariaChecked = String(node?.getAttribute?.('aria-checked') || '').trim().toLowerCase() === 'true';
            const score = modePickerPrimitives.scoreModeOptionCandidate({
              label,
              intent,
              targetIntent,
              optionInsideMenu,
              ariaChecked,
              active: isActive(node),
              area,
              width: rect.w,
              height: rect.h
            });
            const selected = modePickerPrimitives.modeOptionLooksSelected({
              ariaChecked: node?.getAttribute?.('aria-checked'),
              ariaSelected: node?.getAttribute?.('aria-selected'),
              ariaPressed: node?.getAttribute?.('aria-pressed'),
              ariaCurrent: node?.getAttribute?.('aria-current'),
              dataState: node?.getAttribute?.('data-state')
            });
            return { node, label, intent, score, rect, optionInsideMenu, selected };
          })
          .filter((item) => item.score >= 0 && item.optionInsideMenu)
          .sort((a, b) => b.score - a.score);
        const targetOption = optionCandidates[0] || null;
        if (targetOption && menuRoots.length) {
          // Click the interactive row rather than a bare text node scored for
          // its clean label; the row is what carries the click handler.
          const clickableOf = (n) =>
            n?.closest('button, a, li, label, [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], [role="radio"], [data-radix-collection-item]') || n;
          const clickNode = clickableOf(targetOption.node);
          const clickNodeInsideMenu =
            clickNode !== targetOption.node && menuRoots.some((root) => root.contains(clickNode));
          const clickNodeRect = clickNodeInsideMenu ? rectOf(clickNode) : null;
          const clickRect =
            clickNodeRect && clickNodeRect.w > 0 && clickNodeRect.w <= 600 && clickNodeRect.h <= 140
              ? clickNodeRect
              : targetOption.rect;
          // A target-intent option that the menu itself marks selected — on the
          // scored node or on its clickable row — is the live mode while the
          // popover stays open: the same bet the power slider path makes with
          // mode_power_active.
          const rowLooksSelected =
            targetOption.selected ||
            (clickNodeInsideMenu &&
              modePickerPrimitives.modeOptionLooksSelected({
                ariaChecked: clickNode?.getAttribute?.('aria-checked'),
                ariaSelected: clickNode?.getAttribute?.('aria-selected'),
                ariaPressed: clickNode?.getAttribute?.('aria-pressed'),
                ariaCurrent: clickNode?.getAttribute?.('aria-current'),
                dataState: clickNode?.getAttribute?.('data-state')
              }));
          if (rowLooksSelected) {
            return {
              active: true,
              action: 'none',
              reason: 'mode_option_marked_selected',
              targetIntent,
              activeIntent: targetOption.intent,
              label: targetOption.label || null,
              evidenceKind: 'checked_menu_option',
              menuOpen: true,
              menuText,
              optionHints
            };
          }
          return {
            active: false,
            action: 'pointer_option',
            reason: 'clicked_mode_option',
            targetIntent,
            activeIntent: ariaActiveTrigger?.intent || null,
            label: targetOption.label || null,
            rect: clickRect,
            menuOpen: true,
            menuText,
            optionHints
          };
        }

        const trigger = triggerCandidates[0] || null;
        if (trigger) {
          return {
            active: false,
            action: 'pointer_trigger',
            reason: 'clicked_mode_trigger',
            targetIntent,
            activeIntent: ariaActiveTrigger?.intent || null,
            label: trigger.label || null,
            rect: trigger.rect,
            signature: trigger.signature,
            menuOpen: menuRoots.length > 0,
            menuText,
            optionHints
          };
        }

        const composerHints = triggerPool
          .map((n) => labelOf(n))
          .filter(Boolean)
          .filter((label, index, arr) => arr.indexOf(label) === index)
          .slice(0, 12);
        return {
          active: false,
          action: 'none',
          reason: 'mode_controls_not_found',
          targetIntent,
          activeIntent: ariaActiveTrigger?.intent || null,
          menuOpen: menuRoots.length > 0,
          menuText,
          optionHints,
          composerHints
        };
      })()`);
    last = snap;
    if (pendingTriggerSignature && snap?.action === 'pointer_trigger' && !snap?.menuOpen && snap?.signature === pendingTriggerSignature) {
      blockedTriggerSignatures.add(pendingTriggerSignature);
      pendingTriggerSignature = null;
      await sleep(200);
      continue;
    }
    if (pendingTriggerSignature && (snap?.menuOpen || snap?.signature !== pendingTriggerSignature || snap?.action !== 'pointer_trigger')) {
      pendingTriggerSignature = null;
    }
    if (snap?.settled) break;
    if (snap?.active) {
      const activation = { ...snap, clicked: attempts.length > 0, attempts: attempts.map((item) => ({ ...item })) };
      if (modeIntentActivationLooksTrusted(activation)) return activation;
      last = {
        ...activation,
        active: false,
        reason: 'mode_activation_untrusted',
        untrustedReason: activation.reason || null
      };
      await sleep(250);
      continue;
    }
    if ((snap?.action === 'pointer_trigger' || snap?.action === 'pointer_option' || snap?.action === 'pointer_power') && snap?.rect?.w > 0 && snap?.rect?.h > 0) {
      if (snap.action === 'pointer_option') {
        const optionKey = [
          Math.round(snap.rect.x),
          Math.round(snap.rect.y),
          Math.round(snap.rect.w),
          Math.round(snap.rect.h),
          String(snap.label || '')
        ].join(':');
        if (optionKey === ineffectiveOptionKey) ineffectiveOptionClicks += 1;
        else {
          ineffectiveOptionKey = optionKey;
          ineffectiveOptionClicks = 1;
        }
        // Repeated snapshots proposing the same option mean the click is not
        // taking effect. Dismiss the menu once so the composer trigger can be
        // re-read (the only confirmations that work while the menu is open are
        // the slider and selected-option checks above), then stop clicking and
        // fail with the observed state instead of spinning to the timeout.
        if (ineffectiveOptionClicks >= 3 && !dismissedMenuAfterIneffectiveClicks) {
          dismissedMenuAfterIneffectiveClicks = true;
          await page.sendKey('Escape');
          await sleep(450);
          continue;
        }
        if (ineffectiveOptionClicks >= 4) {
          last = { ...snap, reason: 'mode_option_click_ineffective' };
          break;
        }
      }
      if (snap.action === 'pointer_power') {
        // A track click does not move every power slider; a fresh tab that
        // sits on Instant has been observed ignoring it entirely. Escalate
        // per unchanging powerIndex: click, drag the thumb, set by keyboard,
        // then dismiss the power path so the menu options take over.
        const powerKey = `index:${Number(snap.powerIndex)}`;
        if (powerKey === ineffectivePowerKey) ineffectivePowerClicks += 1;
        else {
          ineffectivePowerKey = powerKey;
          ineffectivePowerClicks = 1;
        }
        if (ineffectivePowerClicks >= 4) {
          powerPathDismissed = true;
          last = { ...snap, reason: 'mode_power_click_ineffective' };
          await page.sendKey('Escape');
          await sleep(450);
          continue;
        }
        attempts.push(modeIntentClickAttempt(snap));
        const targetCx = Math.round(snap.rect.x + snap.rect.w / 2);
        const targetCy = Math.round(snap.rect.y + snap.rect.h / 2);
        if (ineffectivePowerClicks === 1) {
          await page.clickAt(targetCx, targetCy, null, { throwIfStopRequested: () => run.throwIfStopRequested() });
        } else if (ineffectivePowerClicks === 2 && Number(snap.thumbRect?.w) > 0 && Number(snap.thumbRect?.h) > 0) {
          const thumbCx = Math.round(snap.thumbRect.x + snap.thumbRect.w / 2);
          const thumbCy = Math.round(snap.thumbRect.y + snap.thumbRect.h / 2);
          await page.moveMouseTo(thumbCx, thumbCy, { throwIfStopRequested: () => run.throwIfStopRequested() });
          await page.mouseDown(thumbCx, thumbCy, { button: 'left', clickCount: 1 });
          await sleep(jitter(40, 90));
          await page.moveMouseTo(targetCx, targetCy, { throwIfStopRequested: () => run.throwIfStopRequested() });
          await page.mouseUp(targetCx, targetCy, { button: 'left', clickCount: 1 });
        } else {
          const thumbCx = Math.round((snap.thumbRect?.x || snap.rect.x) + ((snap.thumbRect?.w || snap.rect.w) / 2));
          const thumbCy = Math.round((snap.thumbRect?.y || snap.rect.y) + ((snap.thumbRect?.h || snap.rect.h) / 2));
          await page.clickAt(thumbCx, thumbCy, null, { throwIfStopRequested: () => run.throwIfStopRequested() });
          await sleep(jitter(120, 220));
          // One arrow press per level, in either direction (Pro down to
          // Medium needs ArrowLeft). ChatGPT's current slider (live
          // 2026-12-13) moves on ArrowLeft and ArrowRight and ignores End.
          const targetIndex = Number(snap.targetPowerIndex);
          const delta = Number.isInteger(targetIndex) && Number.isInteger(Number(snap.powerIndex))
            ? targetIndex - Number(snap.powerIndex)
            : 0;
          for (let i = 0; i < Math.abs(delta); i += 1) {
            await page.sendKey(delta > 0 ? 'ArrowRight' : 'ArrowLeft');
            await sleep(jitter(40, 90));
          }
        }
        if (shouldTrackPendingModeTrigger(snap)) pendingTriggerSignature = snap.signature;
        lastClickAt = Date.now();
        await sleep(450);
        continue;
      }
      attempts.push(modeIntentClickAttempt(snap));
      const cx = Math.round(snap.rect.x + Math.max(6, Math.min(snap.rect.w - 6, snap.rect.w / 2)));
      const cy = Math.round(snap.rect.y + Math.max(6, Math.min(snap.rect.h - 6, snap.rect.h / 2)));
      await page.clickAt(cx, cy, null, { throwIfStopRequested: () => run.throwIfStopRequested() });
      if (shouldTrackPendingModeTrigger(snap)) pendingTriggerSignature = snap.signature;
      lastClickAt = Date.now();
      await sleep(450);
      continue;
    }
    await sleep(250);
  }

  // After the power path gave up, the menu fallback can spend the rest of the
  // window clicking triggers (live 2026-12-13: the current menu has no Pro
  // option row); a trigger or option click is then not what failed.
  const finalReason = powerPathDismissed && /^clicked_mode_(trigger|option)$/.test(String(last?.reason || ''))
    ? 'mode_power_click_ineffective'
    : last?.reason;
  const err = new Error('mode_intent_activation_failed');
  const reason = clipText(finalReason || 'mode_activation_timeout', 160) || 'mode_activation_timeout';
  err.data = {
    reason,
    targetIntent: normalizedIntent,
    attempts: attempts.map((item) => ({ ...item })),
    state: last || null,
    stage: 'before_send',
    modeIntentProvenance: buildModeIntentProvenance({
      activation: { ...(last || {}), active: false, targetIntent: normalizedIntent, reason, attempts },
      stage: 'before_send'
    })
  };
  throw err;
}
