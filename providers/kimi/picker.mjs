import { createAxisVerification, normalizeOptionLabel, pickerError } from '../../picker-contract.mjs';
import { sanitizeBrowserText } from '../../privacy-projection.mjs';
import { selectorsFromProfile } from '../profile-schema.mjs';
import { waitUntil } from './capture.mjs';

// Named choices read from the signed-in www.kimi.ai composer on 2026-11-18.
// A thinking model's name also brings High, the strongest "Thinking effort" it
// offered; a caller's own effort replaces that default.
export const KIMI_MODE_INTENTS = Object.freeze({
  instant: Object.freeze({ model: 'Instant', effort: null }),
  'k2.8-preview': Object.freeze({ model: 'K2.8 Preview', effort: 'High' }),
  k3: Object.freeze({ model: 'K3', effort: 'High' }),
  'k3.1-pro': Object.freeze({ model: 'K3.1 Pro', effort: 'High' })
});

const CHAT_SURFACE = Object.freeze({ id: 'chat', label: 'Chat', active: true, supported: true });
const SUBMENU_LIST = Object.freeze({ more: 'moreOptions', effort: 'effortOptions' });

const KIMI_PICKER_FALLBACK_ANCHORS = Object.freeze([
  'mode-trigger', 'mode-trigger-model', 'mode-trigger-effort', 'mode-option',
  'mode-option-label', 'mode-more', 'mode-more-option', 'mode-effort-item', 'mode-effort-option'
]);

export function kimiPickerSelectors(profile) {
  return selectorsFromProfile(
    profile,
    {},
    profile?.anchors instanceof Map ? {} : { anchorIds: KIMI_PICKER_FALLBACK_ANCHORS }
  );
}

// --- Functions below that take (a, h) run inside the page. ---

function readKimiModelTrigger(a, h) {
  const trigger = h.first(a.modeTrigger);
  if (!trigger) return { found: false, model: null, effort: null };
  // A hidden label is not what the page shows. On 2026-11-18 Instant showed
  // "Instant | High" with the effort label visible, so Instant still reads it.
  const label = (selectors) => {
    const node = h.first(selectors, trigger);
    return node ? h.textOf(node).replace(/\s+/g, ' ').trim() || null : null;
  };
  return {
    found: true,
    rect: h.rectOf(trigger),
    model: label(a.modeTriggerModel),
    effort: label(a.modeTriggerEffort)
  };
}

function readKimiModelMenu(a, h) {
  const oneLine = (text) => String(text || '').replace(/\s+/g, ' ').trim();
  const option = (node, labelSelectors) => {
    const labelNode = labelSelectors ? h.all(labelSelectors, node)[0] : null;
    const label = oneLine(h.textOf(labelNode || node).trim().split('\n')[0]);
    const whole = oneLine(h.textOf(node));
    return {
      label,
      sublabel: whole.startsWith(label) ? whole.slice(label.length).trim() || null : null,
      key: node.getAttribute('data-moon-key') || null,
      checked: node.getAttribute('aria-checked') === 'true',
      disabled: !!node.disabled || node.getAttribute('aria-disabled') === 'true',
      rect: h.rectOf(node)
    };
  };
  const shown = (selectors, labelSelectors) => h.all(selectors).filter(h.visible).map((node) => option(node, labelSelectors));
  const control = (selectors) => {
    const node = h.first(selectors);
    return node ? h.rectOf(node) : null;
  };
  return {
    options: shown(a.modeOption, a.modeOptionLabel),
    moreOptions: shown(a.modeMoreOption, null),
    effortOptions: shown(a.modeEffortOption, null),
    more: control(a.modeMore),
    effort: control(a.modeEffortItem)
  };
}

// "K3.1 Pro", "k3.1-pro" and " K3.1  Pro" name the same option.
const labelKey = (label) => normalizeOptionLabel(label).toLowerCase().replace(/[\s_-]+/g, ' ');
const sameLabel = (left, right) => left !== null && right !== null && labelKey(left) === labelKey(right);
const openSubmenuOf = (menu) => Object.keys(SUBMENU_LIST).find((kind) => menu[SUBMENU_LIST[kind]].length) || null;
const menuIsOpen = (menu) => menu.options.length > 0 || openSubmenuOf(menu) !== null;

// `wanted` can be the number 0, which must not read as an empty label.
function findOption(options, wanted) {
  const text = String(wanted).trim();
  return options.filter((option) => sameLabel(option.label, text) || option.key?.toLowerCase() === text.toLowerCase());
}

export function createKimiPicker({ profile, selectors = kimiPickerSelectors(profile) }) {
  const readTrigger = (ctx) => ctx.evalScript(readKimiModelTrigger, selectors);
  const readMenu = (ctx) => ctx.evalScript(readKimiModelMenu, selectors);
  // The picker can render after the composer.
  const waitForTrigger = (ctx) => waitUntil(ctx, () => readTrigger(ctx), (value) => value.found, ctx.timings.controlMs);

  async function requireTrigger(ctx) {
    const trigger = await waitForTrigger(ctx);
    if (!trigger.found) throw pickerError('picker_confirmation_failed', { vendorId: 'kimi', reason: 'model_menu_missing' });
    return trigger;
  }

  async function openMenu(ctx) {
    const menu = await readMenu(ctx);
    if (menuIsOpen(menu)) return menu;
    await ctx.clickRect((await requireTrigger(ctx)).rect);
    return await waitUntil(ctx, () => readMenu(ctx), menuIsOpen, ctx.timings.menuMs);
  }

  async function openSubmenu(ctx, kind) {
    const menu = await openMenu(ctx);
    const list = SUBMENU_LIST[kind];
    if (menu[list].length || !menu[kind]) return menu;
    await ctx.clickRect(menu[kind]);
    return await waitUntil(ctx, () => readMenu(ctx), (value) => value[list].length > 0, ctx.timings.menuMs);
  }

  async function pressEscape(ctx) {
    await ctx.page.sendKey('Escape');
    await ctx.sleep(Math.min(150, ctx.timings.menuMs));
  }

  // One Escape can close only the submenu.
  async function closeMenus(ctx) {
    for (let press = 0; press < 3 && menuIsOpen(await readMenu(ctx)); press += 1) await pressEscape(ctx);
  }

  async function restoreMenus(ctx, before) {
    if (!menuIsOpen(before)) return await closeMenus(ctx);
    const submenu = openSubmenuOf(before);
    if (openSubmenuOf(await readMenu(ctx)) === submenu) return;
    if (submenu) await openSubmenu(ctx, submenu);
    else {
      await pressEscape(ctx);
      await openMenu(ctx);
    }
  }

  // Opens the menus to read them and puts them back as they were; no option is
  // clicked, so the selection stays what it was.
  async function listOptions(ctx) {
    const trigger = await requireTrigger(ctx);
    const before = await readMenu(ctx);
    let main;
    let more;
    let effort;
    try {
      main = await openMenu(ctx);
      if (!main.options.length) throw pickerError('picker_confirmation_failed', { vendorId: 'kimi', reason: 'model_menu_did_not_open' });
      more = await openSubmenu(ctx, 'more');
      effort = await openSubmenu(ctx, 'effort');
    } finally {
      await restoreMenus(ctx, before);
    }
    const clean = (text) => (text === null ? null : sanitizeBrowserText(text));
    const common = (option, shown) => ({
      optionId: clean(option.key || option.label),
      label: clean(option.label),
      selected: shown === null ? option.checked : sameLabel(option.label, shown),
      disabled: option.disabled,
      impliedSurface: 'chat',
      supportsFast: false
    });
    const efforts = effort.effortOptions.map((option) => ({
      ...common(option, trigger.effort),
      sliderIndex: null,
      modelLabel: clean(trigger.model)
    }));
    const model = (group) => (option) => {
      const entry = common(option, trigger.model);
      return {
        ...entry,
        sublabel: clean(option.sublabel),
        group,
        // The effort menu was read with the selected model only.
        compatibleEfforts: entry.selected ? efforts : 'unknown'
      };
    };
    return {
      current: {
        model: clean(trigger.model),
        effort: clean(trigger.effort),
        sliderIndex: null,
        surface: 'chat',
        fast: null,
        rawLabel: clean([trigger.model, trigger.effort].filter(Boolean).join(' | ')) || null,
        slug: null
      },
      models: [...main.options.map(model('primary')), ...more.moreOptions.map(model('more'))],
      efforts,
      surfaces: [CHAT_SURFACE],
      tools: []
    };
  }

  // What a rejected caller could have asked for. The rejection stands even when
  // the menus cannot be read.
  async function availableOptions(ctx) {
    try {
      const { current, models, efforts, surfaces, tools } = await listOptions(ctx);
      const brief = ({ optionId, label, group, selected, disabled }) => ({ optionId, label, ...(group ? { group } : {}), selected, disabled });
      return { current, models: models.map(brief), efforts: efforts.map(brief), surfaces, tools };
    } catch {
      return null;
    }
  }

  async function reject(ctx, code, data) {
    throw pickerError(code, { vendorId: 'kimi', ...data, availableOptions: await availableOptions(ctx) });
  }

  // Requests Kimi cannot meet at all. Nothing is typed, attached or selected;
  // the model menus are opened and closed to list what Kimi does offer.
  async function rejectUnsupported(ctx, intent, { research = false, imageGeneration = false } = {}) {
    if (intent?.surface === 'work') {
      await reject(ctx, 'surface_incompatible_with_model', { axis: 'surface', requested: 'work', reason: 'chat_is_the_only_surface' });
    }
    // Kimi has no Fast control: fast: true fails closed, while fast: false is allowed as a no-op.
    if (intent?.fast === true) {
      await reject(ctx, 'fast_toggle_unsupported', { axis: 'fast', requested: true, reason: 'no_fast_control' });
    }
    if (research) await reject(ctx, 'research_requires_chatgpt', { reason: 'final_report_has_no_completion_check' });
    if (imageGeneration) await reject(ctx, 'image_generation_unsupported', { reason: 'no_image_tool' });
  }

  async function choose(ctx, { axis, code, requested, options }) {
    const rejectChoice = async (rejection, reason) => {
      await closeMenus(ctx);
      await reject(ctx, rejection, { axis, requested, reason });
    };
    const [option, ...others] = findOption(options, requested);
    if (!option) await rejectChoice(code, 'option_not_found');
    if (others.length) await rejectChoice('picker_intent_ambiguous', 'several_options_match');
    if (option.disabled) await rejectChoice(code, 'option_disabled');
    if (!sameLabel((await readTrigger(ctx))[axis], option.label)) {
      await ctx.clickRect(option.rect);
      await waitUntil(ctx, () => readTrigger(ctx), (value) => sameLabel(value[axis], option.label), ctx.timings.menuMs);
    }
    await closeMenus(ctx);
    const shown = await readTrigger(ctx);
    // An option the account cannot use may leave the old one selected.
    if (!sameLabel(shown[axis], option.label)) {
      await reject(ctx, code, { axis, requested, reason: 'option_not_selected', shown: { model: shown.model, effort: shown.effort } });
    }
    return option.label;
  }

  async function selectModel(ctx, requested) {
    const { model } = await requireTrigger(ctx);
    if (sameLabel(model, requested)) return model;
    let { options } = await openMenu(ctx);
    if (!findOption(options, requested).length) options = (await openSubmenu(ctx, 'more')).moreOptions;
    return await choose(ctx, { axis: 'model', code: 'model_intent_unsupported', requested, options });
  }

  async function selectEffort(ctx, requested) {
    const { effort } = await requireTrigger(ctx);
    if (sameLabel(effort, String(requested))) return effort;
    const { effortOptions } = await openSubmenu(ctx, 'effort');
    return await choose(ctx, { axis: 'effort', code: 'effort_intent_unsupported', requested, options: effortOptions });
  }

  // A named choice fixes its model. Its effort is only a default, so it yields
  // to the caller's; a different model beside the name stays a conflict.
  function resolveLegacyAliases(intent) {
    const name = intent?.legacyModeIntent ?? null;
    if (name === null) return null;
    if (!Object.hasOwn(KIMI_MODE_INTENTS, name)) {
      throw pickerError('mode_intent_unsupported', { vendorId: 'kimi', requested: name, supported: Object.keys(KIMI_MODE_INTENTS) });
    }
    const named = KIMI_MODE_INTENTS[name];
    return { model: named.model, effort: intent.effort ?? named.effort };
  }

  async function applySelection(ctx, intent, flags = {}) {
    await rejectUnsupported(ctx, intent, flags);
    const model = intent.model === null ? null : await selectModel(ctx, intent.model);
    const effort = intent.effort === null ? null : await selectEffort(ctx, intent.effort);
    // Choosing an effort can change the model, so both are read again.
    const shown = await requireTrigger(ctx);
    for (const [axis, wanted] of Object.entries({ model, effort })) {
      if (wanted !== null && !sameLabel(shown[axis], wanted)) {
        await reject(ctx, 'picker_confirmation_failed', {
          axis,
          requested: intent[axis],
          reason: 'selection_changed_while_applying',
          shown: { model: shown.model, effort: shown.effort }
        });
      }
    }
    return { confirmed: true, model: shown.model, effort: shown.effort, surface: 'chat', fast: null };
  }

  const keeps = (confirmed, shown) => ['model', 'effort'].every((axis) => (
    confirmed[axis] === shown[axis] || sameLabel(confirmed[axis], shown[axis])
  ));

  async function readConfirmationLabel(ctx, { confirmedPicker }) {
    const shown = await readTrigger(ctx);
    if (shown.found && keeps(confirmedPicker, shown)) return { ok: true };
    return {
      ok: false,
      reason: shown.found ? 'picker_changed_before_send' : 'model_menu_missing',
      availableOptions: await availableOptions(ctx)
    };
  }

  // Kimi names the model and effort on the composer, not on the answer, so
  // this is what the chat still shows once the answer is complete. An effort
  // nobody asked for is compared too: it was on the page when Send was clicked.
  async function readAfterAnswer(ctx, { requested, confirmedBeforeSend = null }) {
    const shown = await waitForTrigger(ctx);
    const axis = (name) => {
      const before = confirmedBeforeSend?.[name] ?? null;
      const expected = before ?? requested?.[name] ?? null;
      const after = shown[name];
      let status = 'unverified';
      if (expected !== null && after !== null) status = sameLabel(String(expected), after) ? 'composer_confirmed' : 'mismatch';
      return createAxisVerification({
        requested: requested?.[name] ?? null,
        confirmedBeforeSend: before,
        afterAnswer: after,
        status,
        source: after === null ? null : 'composer_after_answer'
      });
    };
    return {
      model: axis('model'),
      effort: axis('effort'),
      surface: requested?.surface
        ? createAxisVerification({
          requested: requested.surface,
          confirmedBeforeSend: 'chat',
          afterAnswer: 'chat',
          status: 'composer_confirmed',
          source: 'only_surface'
        })
        : null,
      fast: requested?.fast === false
        ? createAxisVerification({
            requested: false,
            actual: false,
            confirmedBeforeSend: false,
            afterAnswer: false,
            status: 'unverified',
            source: 'no_fast_control'
          })
        : null
    };
  }

  return Object.freeze({
    listOptions,
    resolveLegacyAliases,
    rejectUnsupported,
    applySelection,
    readConfirmationLabel,
    readAfterAnswer
  });
}
