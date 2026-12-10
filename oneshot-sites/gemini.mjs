import { readFileSync } from 'node:fs';

import { ONESHOT_REQUIRED_ANCHORS, parseOneShotProfile } from '../oneshot-profile.mjs';

// Gemini's mode picker lists options by purpose, with the model under each,
// and the options depend on the account's plan. Read from the signed-in
// gemini.google.com/app picker on a free account on 2026-11-18:
// "Everyday help" (4 Hydrogen), "Solves complex problems" (4 Hydrogen
// Thinking), "Detailed research" (3.1 Pro); on Google AI Pro on 2026-12-08:
// "Auto", "Everyday help" (4 Hydrogen), "Deeper analysis" (4 Neon), "Code &
// complex work" (4 Carbon). That day "Deeper analysis" answered every question
// with a file attached by an error message. Intents name the purpose, which
// outlives a model rename; the run records the model the page showed, so
// "Auto", which names no model, has no intent. The Deep research tool is not
// offered: its final report has no completion check yet (ADR 0017).
export const GEMINI_MODE_INTENTS = Object.freeze({
  fast: Object.freeze({ option: 'Everyday help' }),
  thinking: Object.freeze({ option: 'Solves complex problems' }),
  pro: Object.freeze({ option: 'Detailed research' }),
  deeper: Object.freeze({ option: 'Deeper analysis' }),
  code: Object.freeze({ option: 'Code & complex work' })
});

// Citation chips opened per answer to read their sources; a longer answer's
// remaining chips keep their inline text without a link.
const MAX_CITATION_CHIPS = 40;

// The image tool, as the signed-in Ultra page showed it on 2026-12-09: a
// checkbox item in the "Upload & tools" menu. Once on, the composer shows an
// "Images" chip and this placeholder; both stay while text is typed.
const IMAGE_TOOL_ITEM = 'Create image';
const IMAGE_TOOL_PLACEHOLDER = 'Describe your image';



export function geminiFreshChatUrl(currentUrl) {
  try {
    const url = new URL(String(currentUrl || ''));
    const account = /^\/u\/(\d+)\//.exec(url.pathname);
    if (url.hostname === 'gemini.google.com' && account) return `https://gemini.google.com/u/${account[1]}/app`;
  } catch {}
  return 'https://gemini.google.com/app';
}

export function readGeminiModePicker(a, h) {
  const trigger = h.all(a.trigger).find(h.visible);
  if (!trigger) return { found: false, options: [] };
  const text = (selectors, root) => {
    const node = h.all(selectors, root)[0];
    return node ? h.textOf(node).trim() : '';
  };
  return {
    found: true,
    rect: h.rectOf(trigger),
    model: text(a.triggerLabel, trigger) || null,
    expanded: trigger.getAttribute('aria-expanded') === 'true',
    options: h.all(a.option).filter(h.visible).map((node) => ({
      label: text(a.optionLabel, node),
      sublabel: text(a.optionSublabel, node),
      checked: node.getAttribute('aria-checked') === 'true',
      disabled: node.getAttribute('aria-disabled') === 'true',
      rect: h.rectOf(node)
    }))
  };
}

export function readGeminiUploadMenu(a, h) {
  const upload = h.first(a.uploadMenu);
  return { upload: upload ? h.rectOf(upload) : null, fileInputs: h.all(a.fileInput).length };
}

// The tools menu's items while it is open, and the two marks the composer
// shows once the image tool is on.
export function readGeminiImageTool(a, h) {
  const upload = h.first(a.uploadMenu);
  const placeholder = h.all(a.placeholder)[0]?.getAttribute('data-placeholder') ?? null;
  const chip = h.first(a.imageChip);
  return {
    upload: upload ? h.rectOf(upload) : null,
    placeholder,
    chip: chip ? chip.getAttribute('aria-label') : null,
    items: h.all(a.toolItem).filter(h.visible).map((node) => ({
      label: h.textOf(node).replace(/\s+/g, ' ').trim(),
      checked: node.getAttribute('aria-checked') === 'true',
      rect: h.rectOf(node)
    }))
  };
}

// Chips in the answer only: one inside the thinking area, or with no size,
// is skipped rather than clicked.
export function locateGeminiCitation(a, h) {
  const turns = h.all(a.assistantTurn);
  const turn = turns[turns.length - 1];
  const chips = turn ? h.all(a.citation, turn) : [];
  const chip = chips[a.index];
  if (!chip) return { count: chips.length, found: false };
  if (h.insideAny(chip, a.answerExclude, turn)) return { count: chips.length, found: false, skipped: 'excluded' };
  const button = h.all(a.citationButton, chip)[0] || chip;
  button.scrollIntoView?.({ block: 'center' });
  if (!h.visible(button)) return { count: chips.length, found: false, skipped: 'no_size' };
  return { count: chips.length, found: true, rect: h.rectOf(button) };
}

// Copies the open source card's links onto the chip, where the engine's
// Markdown converter reads them (data-oneshot-sources). It stamps only when
// the card reads the same as the caller's previous reading (a.expect), so a
// card that still shows the previous chip's links for a moment is not taken
// for this chip's.
export function stampGeminiCitation(a, h) {
  const links = h.all(a.cardLink).filter(h.visible).map((link) => ({
    url: link.getAttribute('href'),
    title: h.textOf(link).replace(/\s+/g, ' ').trim()
  }));
  // A citation of an attached file shows the file's name and no link.
  if (!links.length) {
    for (const node of h.all(a.cardFile).filter(h.visible)) {
      const name = h.textOf(node).replace(/\s+/g, ' ').trim();
      if (name) links.push({ file: name, title: name });
    }
  }
  if (a.countOnly) return { links: links.length };
  const signature = JSON.stringify(links);
  const turns = h.all(a.assistantTurn);
  const chip = turns.length ? h.all(a.citation, turns[turns.length - 1])[a.index] : null;
  if (!chip || !links.length || signature !== a.expect) return { links: links.length, stamped: 0, signature };
  chip.setAttribute('data-oneshot-sources', signature);
  return { links: links.length, stamped: links.length, signature };
}

// What the answer shows of Gemini's tool use. On 2026-11-18 a Pro answer had
// an empty sources-list and no thinking panel; links in that list are the
// sites Gemini shows it used. A thinking panel is not read (its text is
// reasoning), so its presence makes tool use unread rather than none.
export function readGeminiToolSurfaces(a, h) {
  const turns = h.all(a.assistantTurn);
  const turn = turns[turns.length - 1];
  if (!turn) return { found: false };
  const list = h.all(a.sourcesList, turn)[0] || null;
  // Web pages the answer's citation chips name, as stamped by the capture.
  const cited = [];
  for (const chip of h.all(a.citation, turn)) {
    let stamped = [];
    try {
      stamped = JSON.parse(chip.getAttribute('data-oneshot-sources') || '[]');
    } catch {}
    for (const source of Array.isArray(stamped) ? stamped : []) {
      // A text fragment (#:~:text=) only highlights a passage; the page is the same.
      const url = String(source?.url || '').replace(/#:~:.*$/, '');
      if (/^https?:\/\//i.test(url) && !cited.some((page) => page.url === url)) {
        cited.push({ url, title: source.title || null });
      }
    }
  }
  return {
    found: true,
    sourcesList: !!list,
    thoughts: h.all(a.thoughtsPanel, turn).length > 0,
    links: list ? Array.from(list.querySelectorAll('a[href]')).map((link) => ({
      url: link.getAttribute('href'),
      title: h.textOf(link).replace(/\s+/g, ' ').trim()
    })) : [],
    cited
  };
}

function selectors(ctx) {
  return {
    trigger: ctx.selectorsFor('mode-trigger'),
    triggerLabel: ctx.selectorsFor('mode-trigger-label'),
    option: ctx.selectorsFor('mode-option'),
    optionLabel: ctx.selectorsFor('mode-option-label'),
    optionSublabel: ctx.selectorsFor('mode-option-sublabel'),
    uploadMenu: ctx.selectorsFor('upload-menu-button'),
    fileInput: ctx.selectorsFor('file-input'),
    assistantTurn: ctx.selectorsFor('assistant-turn'),
    answerExclude: ctx.selectorsFor('answer-exclude'),
    citation: ctx.selectorsFor('citation'),
    citationButton: ctx.selectorsFor('citation-button'),
    cardLink: ctx.selectorsFor('source-card-link'),
    cardFile: ctx.selectorsFor('source-card-file'),
    sourcesList: ctx.selectorsFor('sources-list'),
    thoughtsPanel: ctx.selectorsFor('thoughts-panel'),
    toolItem: ctx.selectorsFor('tool-menu-item'),
    imageChip: ctx.selectorsFor('image-tool-chip'),
    placeholder: ctx.selectorsFor('composer-placeholder')
  };
}

function errorWithData(message, data = {}) {
  const error = new Error(message);
  error.data = data;
  return error;
}

function selectionError(reason, data = {}) {
  return errorWithData('mode_intent_unavailable', { reason, ...data });
}

// The picker renders a moment after the composer on a fresh chat, so it is
// waited for; null when it never appears.
async function openPicker(ctx, sel) {
  const read = () => ctx.evaluate(readGeminiModePicker, sel);
  const picker = await ctx.waitFor(read, (value) => value.found, ctx.timings.controlMs);
  if (!picker.found) return null;
  if (!picker.expanded) await ctx.click(picker.rect);
  return await ctx.waitFor(read, (value) => value.options.length > 0);
}

async function selectOption(ctx, sel, mode) {
  const read = () => ctx.evaluate(readGeminiModePicker, sel);
  let picker = await openPicker(ctx, sel);
  if (!picker) throw selectionError('mode_picker_missing');
  const choice = picker.options.find((item) => item.label === mode.option);
  if (!choice || choice.disabled) {
    await ctx.closeMenus();
    throw selectionError(choice ? 'option_disabled' : 'option_not_found', {
      options: picker.options.map((item) => `${item.label} (${item.sublabel})`),
      shown: { model: picker.model }
    });
  }
  if (!choice.checked) await ctx.click(choice.rect);
  picker = await ctx.waitFor(read, (value) => !value.expanded);
  if (picker.expanded) await ctx.closeMenus();
  // The picker's own label can shorten the model ("3.1 Pro" showed as "Pro"
  // on 2026-11-18), so the selection is confirmed by the option's checked
  // state in the reopened menu.
  const checked = await readCheckedOption(ctx, sel);
  if (checked?.label !== mode.option) {
    throw selectionError('model_not_selected', {
      shown: { option: checked?.label || null, model: checked?.sublabel || null },
      expected: mode.option
    });
  }
  const after = await read();
  return { shown: { model: checked.sublabel, option: checked.label, selection: checked.label }, label: after.model };
}

async function readCheckedOption(ctx, sel) {
  const picker = await openPicker(ctx, sel);
  if (!picker) return null;
  await ctx.closeMenus();
  return picker.options.find((item) => item.checked) || null;
}

async function applyGeminiMode(ctx, mode) {
  const selected = await selectOption(ctx, selectors(ctx), mode);
  return { confirmed: true, ...selected };
}

async function readGeminiModeLabel(ctx) {
  const picker = await ctx.evaluate(readGeminiModePicker, selectors(ctx));
  return picker.found ? picker.model : null;
}

// On takes both marks: the placeholder alone or the chip alone is not proof.
function imageToolOn(state) {
  return state.placeholder === IMAGE_TOOL_PLACEHOLDER && !!state.chip;
}

function toolItem(state) {
  return state.items.find((entry) => entry.label === IMAGE_TOOL_ITEM) || null;
}

function imageToolReading(state) {
  return { on: imageToolOn(state), shown: { placeholder: state.placeholder, chip: state.chip } };
}

async function readGeminiImageToolState(ctx) {
  return imageToolReading(await ctx.evaluate(readGeminiImageTool, selectors(ctx)));
}

// Opens "Upload & tools" and clicks "Create image" unless it is checked: the
// item toggles. A click the page dropped (one did on 2026-12-09, cause not
// found) leaves the menu open on the unchecked item, so it is clicked once more.
async function enableGeminiImageTool(ctx) {
  const sel = selectors(ctx);
  const read = () => ctx.evaluate(readGeminiImageTool, sel);
  // The tools button renders a moment after the composer on a fresh chat.
  let state = await ctx.waitFor(read, (value) => !!value.upload || imageToolOn(value), ctx.timings.controlMs);
  if (imageToolOn(state)) return imageToolReading(state);
  if (!state.upload) throw errorWithData('image_tool_not_found', { reason: 'tools_button_missing' });
  if (!state.items.length) await ctx.click(state.upload);
  state = await ctx.waitFor(read, (value) => value.items.length > 0);
  // A menu that never opened says nothing about which tools the page has.
  if (!state.items.length) {
    throw errorWithData('image_tool_not_confirmed', { reason: 'tools_menu_not_opened', shown: imageToolReading(state).shown });
  }
  if (!toolItem(state)) {
    await ctx.closeMenus();
    throw errorWithData('image_tool_not_found', { reason: 'menu_item_missing', items: state.items.map((entry) => entry.label) });
  }
  for (let clicks = 0, item = toolItem(state); clicks < 2 && item && !item.checked; clicks += 1, item = toolItem(state)) {
    await ctx.click(item.rect);
    state = await ctx.waitFor(read, imageToolOn);
  }
  // Choosing the item closed the menu on 2026-12-09; one left open would cover the composer.
  if (state.items.length) {
    await ctx.closeMenus();
    state = await read();
  }
  if (!imageToolOn(state)) throw errorWithData('image_tool_not_confirmed', { reason: 'click_not_applied', shown: imageToolReading(state).shown });
  return imageToolReading(state);
}

// While it draws, a Gemini answer shows "Creating your image with Nano Banana
// 3" on its own line, and drops the line once the image is in (2026-12-09).
export function geminiImageModelFromTurnText(text) {
  const match = /(?:^|\n)[ \t]*Creating your image with ([^\n]+)/.exec(String(text || ''));
  return match ? match[1].replace(/[.…\s]+$/u, '').trim() || null : null;
}

// The documents input exists only after "Upload & tools" is opened.
async function revealGeminiFileInput(ctx) {
  const sel = selectors(ctx);
  const read = () => ctx.evaluate(readGeminiUploadMenu, sel);
  let state = await read();
  if (state.fileInputs > 0) return null;
  if (!state.upload) return null;
  await ctx.click(state.upload);
  state = await ctx.waitFor(read, (value) => value.fileInputs > 0);
  return { close: async () => await ctx.closeMenus() };
}

async function prepareGeminiCapture(ctx) {
  const sel = selectors(ctx);
  const first = await ctx.evaluate(locateGeminiCitation, { ...sel, index: 0 });
  const count = Math.min(first.count, MAX_CITATION_CHIPS);
  const cardLinks = () => ctx.evaluate(stampGeminiCitation, { ...sel, countOnly: true });
  let stamped = 0;
  let skipped = 0;
  for (let index = 0; index < count; index += 1) {
    ctx.throwIfStopRequested();
    await ctx.evaluate(locateGeminiCitation, { ...sel, index });
    await ctx.sleep(Math.min(100, ctx.timings.menuMs));
    const chip = await ctx.evaluate(locateGeminiCitation, { ...sel, index });
    if (!chip.found) {
      skipped += 1;
      continue;
    }
    // A card still open from the previous chip would be read as this one's.
    if ((await cardLinks()).links > 0) {
      return { citations: first.count, opened: index, stamped, skipped, stopped: 'card_still_open', sourcesComplete: false };
    }
    await ctx.click(chip.rect);
    let expect = null;
    const result = await ctx.waitFor(async () => {
      const value = await ctx.evaluate(stampGeminiCitation, { ...sel, index, expect });
      expect = value.signature ?? null;
      return value;
    }, (value) => value.stamped > 0);
    if (result.stamped > 0) stamped += 1;
    await ctx.closeMenus();
    await ctx.waitFor(cardLinks, (value) => value.links === 0);
  }
  // Every chip that was clicked must have given its sources, and no chip may
  // lie past the cap.
  return { citations: first.count, opened: count, stamped, skipped, sourcesComplete: stamped === count - skipped && first.count <= MAX_CITATION_CHIPS };
}

// Tool use is "none" only when no chip cites a web page, the sources list
// is present and empty, and no thinking panel shows; web pages the chips cite
// are pages the page shows the answer used.
async function readGeminiToolUse(ctx) {
  const shown = await ctx.evaluate(readGeminiToolSurfaces, selectors(ctx));
  if (!shown.found) return { state: 'unread', reason: 'assistant_turn_missing' };
  const steps = [];
  if (shown.links.length) steps.push({ tool: 'sources_list', title: 'Sources', count: shown.links.length, pages: shown.links });
  if (shown.cited.length) steps.push({ tool: 'cited_pages', title: 'Cited pages', count: shown.cited.length, pages: shown.cited });
  if (steps.length) return { state: 'shown', steps };
  if (shown.thoughts) return { state: 'unread', reason: 'thinking_panel_not_read' };
  if (!shown.sourcesList) return { state: 'unread', reason: 'sources_list_missing' };
  return { state: 'none' };
}

async function readGeminiAnswerSettings(ctx) {
  // Gemini shows the model on the composer's picker, not on the answer; the
  // checked option in its menu names both the model and its purpose.
  const checked = await readCheckedOption(ctx, selectors(ctx));
  if (!checked) return { unreadReason: 'mode_picker_missing' };
  return { model: checked.sublabel || null, mode: checked.label || null, selection: checked.label || null, source: 'mode-picker-menu-after-answer' };
}

const profile = parseOneShotProfile(
  JSON.parse(readFileSync(new URL('./gemini.json', import.meta.url), 'utf8')),
  { vendorId: 'gemini', requiredAnchorIds: ONESHOT_REQUIRED_ANCHORS }
);

export const geminiAdapter = Object.freeze({
  vendorId: 'gemini',
  vendorName: 'Gemini',
  profile,
  modeIntents: GEMINI_MODE_INTENTS,
  // Exact answer-body texts that are progress, not an answer. Neither was
  // seen live yet; both only delay completion if an answer is exactly that.
  progressLabels: Object.freeze(['just a sec', 'thinking']),
  // Google's rate check ("unusual traffic") answers on google.com/sorry/; a
  // script that loaded ten chats in about 40 seconds was sent there (2026-12-09).
  blockedUrls: Object.freeze([/^https?:\/\/[^/]*\bgoogle\.[a-z.]+\/sorry\//i]),
  freshChatUrl: geminiFreshChatUrl,
  enableImageTool: enableGeminiImageTool,
  readImageTool: readGeminiImageToolState,
  imageModelFromTurnText: geminiImageModelFromTurnText,
  applyMode: applyGeminiMode,
  readModeLabel: readGeminiModeLabel,
  revealFileInput: revealGeminiFileInput,
  prepareCapture: prepareGeminiCapture,
  readToolUse: readGeminiToolUse,
  readAnswerSettings: readGeminiAnswerSettings
});
