import { normalizeOptionLabel, pickerError } from '../../picker-contract.mjs';
import { redactForbiddenSecrets } from '../../privacy-projection.mjs';

// Gemini's picker lists options by purpose, with a model name under each, and the
// options depend on the account's plan. Seen on a free account (2026-11-18):
// "Everyday help" (4 Hydrogen), "Solves complex problems" (4 Hydrogen
// Thinking), "Detailed research" (3.1 Pro); on Google AI Ultra (2026-12-16):
// "Auto", "Everyday help" (4 Hydrogen), "Deeper analysis" (4 Neon), "Code &
// complex work" (4 Carbon) and a "Thinking level" submenu. Mode intents name the
// purpose, which outlives a model rename; "Auto" names no model, so it has no
// mode intent and is reached by its label.
export const GEMINI_MODE_INTENTS = Object.freeze({
  fast: Object.freeze({ option: 'Everyday help' }),
  thinking: Object.freeze({ option: 'Solves complex problems' }),
  pro: Object.freeze({ option: 'Detailed research' }),
  deeper: Object.freeze({ option: 'Deeper analysis' }),
  code: Object.freeze({ option: 'Code & complex work' })
});

// The React page (2026-12-16) says "Create images"; the Angular page before it
// said "Create image".
export const IMAGE_TOOL_LABEL = /^create images?$/i;
const CANVAS_LABEL = /^canvas$/i;

const AFTER_ANSWER_MENU = 'mode-picker-menu-after-answer';
const AFTER_ANSWER_TRIGGER = 'mode-picker-trigger-after-answer';

// The names the shared page functions give four of the anchors; every other
// anchor is read under its own id in camel case.
const SHARED_SELECTOR_NAMES = Object.freeze({
  'signed-out-marker': 'signedOut',
  'send-button': 'send',
  'stop-button': 'stop',
  'idle-signal': 'idle'
});

export function geminiSelectors(profile) {
  const nameOf = (anchorId) => SHARED_SELECTOR_NAMES[anchorId] || anchorId.replace(/-(\w)/g, (_, letter) => letter.toUpperCase());
  return Object.freeze(Object.fromEntries(
    [...profile.anchors.keys()].map((anchorId) => [nameOf(anchorId), Object.freeze(profile.selectorsFor(anchorId))])
  ));
}

// The same value with change() applied to every string in it.
export function mapStrings(value, change) {
  if (typeof value === 'string') return change(value);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, change));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapStrings(item, change)]));
  }
  return value;
}

// Error data can quote the page, so no secret address or token in it survives.
export function geminiError(code, data = {}) {
  return pickerError(code, mapStrings({ vendorId: 'gemini', ...data }, (text) => redactForbiddenSecrets(text)));
}

// Chrome gives a minimized window no clicks, so a menu that stayed shut on a
// hidden page most likely failed for that reason; the error says so.
export function hiddenPageData(state) {
  return state?.visibility === 'hidden' ? { pageVisibility: 'hidden' } : {};
}

// Reads until accept() holds or timeoutMs passes; returns the last reading.
// Cleanup passes stoppable: false, so a stopped run still closes its menus.
export async function waitFor(ctx, read, accept, { timeoutMs = ctx.timings.menuMs, stoppable = true } = {}) {
  const start = Date.now();
  let value = await read();
  while (!accept(value) && Date.now() - start < timeoutMs) {
    if (stoppable) ctx.throwIfStopRequested();
    await ctx.sleep(Math.min(250, ctx.timings.pollMs));
    value = await read();
  }
  return value;
}

// Everything the composer's two menus show: the mode picker with its Thinking
// level submenu, the tools menu, and the marks of an active image tool.
function readGeminiMenus(a, h) {
  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  // Google's icon fonts draw a name like "keyboard_arrow_right" as a picture;
  // in the text it is only noise.
  const isIcon = (node) => h.matchesAny(node, a.icon) ||
    /symbols|icons/i.test(String(window.getComputedStyle(node).fontFamily || ''));
  const words = (node) => Array.from(node.childNodes || []).flatMap((child) => {
    if (child.nodeType === 3) {
      const text = clean(child.textContent);
      return text && !/^[a-z]+(?:_[a-z0-9]+)+$/.test(text) ? [text] : [];
    }
    return child.nodeType === 1 && !isIcon(child) ? words(child) : [];
  });
  const menuOf = (node) => {
    for (let current = node; current; current = current.parentElement) if (h.matchesAny(current, a.menu)) return current;
    return null;
  };
  const isOn = (node, name) => node.getAttribute(name) === 'true';
  const describe = (node) => {
    const text = words(node);
    const label = h.all(a.modeOptionLabel, node)[0];
    const sublabel = h.all(a.modeOptionSublabel, node)[0];
    return {
      optionId: node.getAttribute('data-test-id'),
      label: label ? clean(h.textOf(label)) : text[0] || '',
      sublabel: (sublabel ? clean(h.textOf(sublabel)) : text.slice(1).join(' ')) || null,
      checked: isOn(node, 'aria-checked'),
      disabled: isOn(node, 'aria-disabled') || node.hasAttribute('data-disabled'),
      rect: h.rectOf(node)
    };
  };
  const isEffortTrigger = (node) => /^thinking level\b/i.test(words(node).join(' '));

  const trigger = h.first(a.modeTrigger);
  const effortTrigger = h.all(a.effortTrigger).filter(h.visible).find(isEffortTrigger) || null;
  const primaryMenu = effortTrigger ? menuOf(effortTrigger) : null;
  const inPrimary = (node) => !primaryMenu || menuOf(node) === primaryMenu;
  const toolsTrigger = h.first(a.toolsMenuButton);
  const triggerLabel = trigger ? h.all(a.modeTriggerLabel, trigger)[0] : null;
  const placeholder = h.all(a.composerPlaceholder)[0] || null;
  const chip = h.first(a.imageToolChip);
  return {
    visibility: String(document.visibilityState || ''),
    trigger: trigger ? {
      rect: h.rectOf(trigger),
      expanded: isOn(trigger, 'aria-expanded'),
      // Only an accessible name that states the selection counts; a fixed one
      // would read as "unchanged" after any change.
      label: /^selected model:\s*(.+)$/i.exec(clean(trigger.getAttribute('aria-label')))?.[1] ||
        (triggerLabel ? clean(h.textOf(triggerLabel)) : words(trigger).join(' ')) || null
    } : null,
    options: h.all(a.modeOption).filter(h.visible).filter(inPrimary).map(describe),
    effortTrigger: effortTrigger ? { rect: h.rectOf(effortTrigger) } : null,
    efforts: primaryMenu
      ? h.all(a.effortOption).filter(h.visible).filter((node) => !inPrimary(node)).map(describe)
      : [],
    toolsTrigger: toolsTrigger ? { rect: h.rectOf(toolsTrigger) } : null,
    tools: h.all(a.toolMenuItem)
      .filter((node) => h.visible(node) && !isEffortTrigger(node))
      .map((node) => ({ ...describe(node), label: words(node).join(' ') })),
    fileInputs: h.all(a.fileInput).length,
    placeholder: placeholder ? placeholder.getAttribute('data-placeholder') ?? placeholder.getAttribute('aria-label') : null,
    chip: chip ? chip.getAttribute('aria-label') : null
  };
}

export function readMenus(ctx, selectors) {
  return ctx.evalScript(readGeminiMenus, selectors);
}

function openMenuCount(state) {
  return [state.options, state.efforts, state.tools].filter((items) => items.length > 0).length;
}

// Escape can close the submenu alone or the whole picker, so it is pressed
// until no menu shows, and never when none does.
export async function closeGeminiMenus(ctx, selectors) {
  const read = () => readMenus(ctx, selectors);
  let state = await read();
  for (let presses = 0; presses < 3 && openMenuCount(state) > 0; presses += 1) {
    const open = openMenuCount(state);
    await ctx.page.sendKey('Escape');
    state = await waitFor(ctx, read, (value) => openMenuCount(value) < open, { stoppable: false });
  }
  return state;
}

// Clicks until the menu's items show. A page can drop a click (one did on
// 2026-12-09, cause not found), so a menu still shut gets one more; a hidden
// page gets none.
async function clickUntilOpen(ctx, read, { rect, isOpen, isOpening = () => false }) {
  let state = await read();
  for (let clicks = 0; clicks < 2 && !isOpen(state) && rect(state); clicks += 1) {
    if (!isOpening(state)) await ctx.clickRect(rect(state));
    state = await waitFor(ctx, read, isOpen);
    if (state.visibility === 'hidden') break;
  }
  return state;
}

// Opens the composer's tools menu and returns the reading, with no items when
// the button is missing or the menu stayed shut.
export async function openGeminiToolsMenu(ctx, selectors) {
  const read = () => readMenus(ctx, selectors);
  if ((await read()).options.length) await closeGeminiMenus(ctx, selectors);
  return await clickUntilOpen(ctx, read, {
    rect: (state) => state.toolsTrigger?.rect,
    isOpen: (state) => state.tools.length > 0
  });
}

export function createGeminiPicker({ profile, selectors = geminiSelectors(profile) }) {
  const read = (ctx) => readMenus(ctx, selectors);
  const close = (ctx) => closeGeminiMenus(ctx, selectors);

  const notOpened = (reason, state) => geminiError('picker_confirmation_failed', { reason, ...hiddenPageData(state) });

  // The picker renders a moment after the composer on a fresh page, so it is
  // waited for.
  async function openPicker(ctx) {
    let state = await waitFor(ctx, () => read(ctx), (value) => !!value.trigger, { timeoutMs: ctx.timings.controlMs });
    if (!state.trigger) throw notOpened('mode_picker_missing', state);
    if (state.tools.length) await close(ctx);
    state = await clickUntilOpen(ctx, () => read(ctx), {
      rect: (value) => value.trigger?.rect,
      isOpen: (value) => value.options.length > 0,
      isOpening: (value) => value.trigger.expanded
    });
    if (!state.options.length) throw notOpened('mode_menu_not_opened', state);
    return state;
  }

  // The open picker with its Thinking level submenu open too, when the account
  // has one.
  async function openEffortMenu(ctx) {
    const state = await openPicker(ctx);
    if (!state.effortTrigger) return state;
    const opened = await clickUntilOpen(ctx, () => read(ctx), {
      rect: (value) => value.effortTrigger?.rect,
      isOpen: (value) => value.efforts.length > 0
    });
    if (!opened.efforts.length) throw notOpened('effort_menu_not_opened', opened);
    return opened;
  }

  function describeOptions(state) {
    const selected = state.options.find((option) => option.checked) || null;
    const efforts = state.efforts.map((effort) => ({
      optionId: effort.label.toLowerCase(),
      label: effort.label,
      modelLabel: selected?.label ?? null,
      impliedSurface: 'chat',
      supportsFast: false,
      selected: effort.checked,
      disabled: effort.disabled
    }));
    return {
      current: {
        model: selected?.label ?? null,
        effort: efforts.find((effort) => effort.selected)?.label ?? null,
        surface: 'chat',
        fast: null,
        rawLabel: state.trigger?.label ?? null,
        slug: selected?.optionId ?? null
      },
      models: state.options.map((option) => ({
        optionId: option.optionId || option.label,
        label: option.label,
        sublabel: option.sublabel,
        group: 'primary',
        selected: option.checked,
        disabled: option.disabled,
        impliedSurface: 'chat',
        supportsFast: false,
        // The submenu belongs to the selected model; another model's levels
        // are not shown until it is selected.
        compatibleEfforts: option.checked ? efforts : 'unknown'
      })),
      efforts,
      surfaces: [{ id: 'chat', label: 'Chat', active: true, supported: true }]
    };
  }

  // Reads the whole picker and leaves every menu closed.
  async function readPicker(ctx) {
    try {
      return describeOptions(await openEffortMenu(ctx));
    } finally {
      await close(ctx);
    }
  }

  // The part of a reading an error carries: what could have been asked for.
  function offered(options) {
    return {
      models: options.models.map(({ optionId, label, sublabel, selected, disabled }) => ({ optionId, label, sublabel, selected, disabled })),
      efforts: options.efforts.map(({ optionId, label, selected, disabled }) => ({ optionId, label, selected, disabled })),
      surfaces: options.surfaces
    };
  }

  async function restoreMenus(ctx, before) {
    await close(ctx);
    if (before.options.length) await (before.efforts.length ? openEffortMenu(ctx) : openPicker(ctx));
    if (before.tools.length) await openGeminiToolsMenu(ctx, selectors);
  }

  async function listOptions(ctx) {
    const before = await read(ctx);
    try {
      const options = describeOptions(await openEffortMenu(ctx));
      const menu = await openGeminiToolsMenu(ctx, selectors);
      if (menu.toolsTrigger && !menu.tools.length) throw notOpened('tools_menu_not_opened', menu);
      const tool = (id, pattern, supported) => menu.tools.filter((item) => pattern.test(item.label)).slice(0, 1)
        .map((item) => ({ id, label: item.label, supported: supported && !item.disabled, active: item.checked }));
      return {
        ...options,
        // Canvas is on the page, but no request flag turns it on.
        tools: [...tool('create-images', IMAGE_TOOL_LABEL, true), ...tool('canvas', CANVAS_LABEL, false)]
      };
    } finally {
      await restoreMenus(ctx, before).catch(() => {});
    }
  }

  function resolveLegacyAliases(intent) {
    const name = intent?.legacyModeIntent ?? null;
    if (name === null) return null;
    // Own properties only: "constructor" must not resolve through the prototype.
    if (!Object.hasOwn(GEMINI_MODE_INTENTS, name)) {
      throw geminiError('mode_intent_unsupported', { modeIntent: name, supported: Object.keys(GEMINI_MODE_INTENTS) });
    }
    return { model: GEMINI_MODE_INTENTS[name].option };
  }

  const sameText = (left, right) => normalizeOptionLabel(left).toLowerCase() === normalizeOptionLabel(right).toLowerCase();

  // A request can name an option by its label (the purpose), its id, or the
  // model name under it, tried in that order.
  function findModel(options, requested) {
    for (const field of ['label', 'optionId', 'sublabel']) {
      const found = options.models.filter((model) => model[field] && sameText(model[field], requested));
      if (found.length > 1) {
        throw geminiError('picker_intent_ambiguous', { axis: 'model', requested, availableOptions: offered(options) });
      }
      if (found.length) return found[0];
    }
    return null;
  }

  function requireOption(option, { code, axis, requested, options, reason = 'option_not_found' }) {
    if (option && !option.disabled) return option;
    throw geminiError(code, {
      axis,
      requested,
      reason: option ? 'option_disabled' : reason,
      availableOptions: offered(options)
    });
  }

  function requireModel(options, requested) {
    return requireOption(findModel(options, requested), { code: 'model_intent_unsupported', axis: 'model', requested, options });
  }

  function requireEffort(options, requested) {
    return requireOption(options.efforts.find((effort) => sameText(effort.label, requested)), {
      code: 'effort_intent_unsupported',
      axis: 'effort',
      requested,
      options,
      reason: options.efforts.length ? 'option_not_found' : 'effort_not_offered'
    });
  }

  async function refuseUnsupportedAxes(ctx, intent, { research }) {
    const refusal = research
      ? { code: 'research_requires_chatgpt', axis: 'research', requested: true }
      : intent.surface === 'work'
        ? { code: 'surface_incompatible_with_model', axis: 'surface', requested: 'work', reason: 'surface_not_offered' }
        : intent.fast === true
          ? { code: 'fast_toggle_unsupported', axis: 'fast', requested: true }
          : null;
    if (!refusal) return;
    const options = await readPicker(ctx).catch(() => null);
    const { code, ...data } = refusal;
    throw geminiError(code, { ...data, availableOptions: options ? offered(options) : null });
  }

  // Selects each requested axis, then reopens the menu and reads all of them
  // again: choosing a model can change the Thinking level, and the closed
  // trigger can shorten a name ("3.1 Pro" showed as "Pro" on 2026-11-18).
  async function applySelection(ctx, intent, { research = false } = {}) {
    await refuseUnsupportedAxes(ctx, intent, { research });
    const wantedModel = intent.model ?? resolveLegacyAliases(intent)?.model ?? null;
    const wantedEffort = intent.effort ?? null;
    try {
      let state = wantedEffort === null ? await openPicker(ctx) : await openEffortMenu(ctx);
      let options = describeOptions(state);
      let model = wantedModel === null ? null : requireModel(options, wantedModel);
      if (model && !model.selected) {
        // Opened for the Thinking level, the submenu can cover the option.
        await close(ctx);
        state = await openPicker(ctx);
        model = requireModel(describeOptions(state), wantedModel);
        await ctx.clickRect(state.options.find((option) => (option.optionId || option.label) === model.optionId).rect);
        await waitFor(ctx, () => read(ctx), (value) => !value.options.length);
        if (wantedEffort !== null) {
          state = await openEffortMenu(ctx);
          options = describeOptions(state);
        }
      }
      if (wantedEffort !== null) {
        const effort = requireEffort(options, wantedEffort);
        if (!effort.selected) {
          await ctx.clickRect(state.efforts.find((item) => item.label === effort.label).rect);
          await waitFor(ctx, () => read(ctx), (value) => !value.efforts.length || value.efforts.some((item) => item.checked && item.label === effort.label));
        }
      }
      await close(ctx);

      const shown = describeOptions(await (wantedEffort === null ? openPicker(ctx) : openEffortMenu(ctx)));
      const closed = await close(ctx);
      const selected = shown.models.find((option) => option.selected) || null;
      const drifted = (model && selected?.optionId !== model.optionId)
        ? 'model'
        : (wantedEffort !== null && !sameText(shown.current.effort, wantedEffort)) ? 'effort' : null;
      if (drifted || !selected) {
        throw geminiError('picker_confirmation_failed', {
          reason: 'selection_not_confirmed',
          axis: drifted || 'model',
          requested: drifted === 'effort' ? wantedEffort : wantedModel,
          availableOptions: offered(shown)
        });
      }
      return {
        confirmed: true,
        optionId: selected.optionId,
        model: selected.label,
        modelName: selected.sublabel,
        effort: shown.current.effort,
        surface: 'chat',
        fast: false,
        rawLabel: closed.trigger?.label ?? null
      };
    } finally {
      await close(ctx).catch(() => {});
    }
  }

  // Which requested axis no longer reads as it was confirmed.
  function driftedAxis(requested, confirmed, options) {
    if (requested.model !== null && options.current.slug !== confirmed.optionId && !sameText(options.current.model, confirmed.model)) return 'model';
    if (requested.effort !== null && !sameText(options.current.effort, confirmed.effort)) return 'effort';
    return null;
  }

  // Read right before Send. The closed trigger answers without opening
  // anything while a prompt is staged; it names the Thinking level only on the
  // React page, so a pinned level it does not name is read from the menu.
  async function readConfirmationLabel(ctx, { requested, confirmedPicker }) {
    const label = (await read(ctx)).trigger?.label ?? null;
    const namesEffort = requested.effort === null ||
      String(label || '').toLowerCase().split(' ').includes(String(confirmedPicker.effort).toLowerCase());
    if (label !== null && label === confirmedPicker.rawLabel && namesEffort) return { ok: true, label };
    const options = await readPicker(ctx);
    const axis = driftedAxis(requested, confirmedPicker, options);
    return axis
      ? { ok: false, label, reason: `${axis}_changed_before_send`, availableOptions: offered(options) }
      : { ok: true, label };
  }

  // Gemini shows the model on the composer, not on the answer, so this is the
  // composer's word and never the server's. Options are compared by purpose:
  // after an answer used up an allowance, the model line of an option read
  // "Limit resets Nov 18, 7:03 AM" while the option was still the selected one.
  async function readAfterAnswer(ctx, { requested, confirmedBeforeSend: confirmed = null } = {}) {
    let label = null;
    let options = null;
    // The answer is already in hand; a menu that will not open must not cost it.
    try {
      label = (await read(ctx)).trigger?.label ?? null;
      options = await readPicker(ctx);
    } catch {}
    const triggerUnchanged = label !== null && label === (confirmed?.rawLabel ?? null);
    const axis = (name, afterAnswer, wanted, matches) => {
      const base = { requested: wanted, confirmedBeforeSend: wanted === null ? null : confirmed?.[name] ?? null };
      if (wanted === null || !confirmed) {
        return { ...base, afterAnswer, status: 'unverified', source: options ? AFTER_ANSWER_MENU : null };
      }
      if (options) return { ...base, afterAnswer, status: matches ? 'composer_confirmed' : 'mismatch', source: AFTER_ANSWER_MENU };
      return triggerUnchanged
        ? { ...base, afterAnswer: confirmed[name], status: 'composer_confirmed', source: AFTER_ANSWER_TRIGGER }
        : { ...base, afterAnswer: null, status: 'unverified', source: null };
    };
    const wantedModel = requested?.model ?? null;
    const wantedEffort = requested?.effort ?? null;
    const drifted = (pinned) => !confirmed || !options || driftedAxis({ model: null, effort: null, ...pinned }, confirmed, options) !== null;
    return {
      model: axis('model', options?.current.model ?? null, wantedModel, !drifted({ model: wantedModel })),
      effort: wantedEffort === null && !options?.current.effort
        ? null
        : axis('effort', options?.current.effort ?? null, wantedEffort, !drifted({ effort: wantedEffort })),
      surface: requested?.surface ? axis('surface', 'chat', requested.surface, true) : null,
      fast: requested?.fast === false ? axis('fast', false, false, true) : null
    };
  }

  return Object.freeze({ listOptions, resolveLegacyAliases, applySelection, readConfirmationLabel, readAfterAnswer });
}
