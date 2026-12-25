import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ChromeCdpBrowserBackend } from '../chrome-cdp-backend.mjs';
import { PROVIDER_REQUIRED_ANCHORS } from '../providers/profile-schema.mjs';
import { ProviderCore, validateProviderAdapter, waitFor } from '../provider-core.mjs';
import { createGeminiAdapter, geminiAdapter, isNewAssistantTurn } from '../providers/gemini/adapter.mjs';
import { GEMINI_MODE_INTENTS, geminiError } from '../providers/gemini/picker.mjs';
import { createFakePage, el, FAST_TIMINGS as FAST } from './fixtures/provider-fake-dom.mjs';

const branch = (anchorId, kind) => geminiAdapter.profile.anchors.get(anchorId).branches.find((item) => item.kind === kind)?.selector;

// The picker on a Google AI Ultra account, read on 2026-12-16.
const ULTRA = [
  { id: 'bard-mode-option-1d44b34bcaa1c04d', label: 'Auto', sublabel: 'Adapts to your needs', short: 'Auto' },
  { id: 'bard-mode-option-56fdd199312815e2', label: 'Everyday help', sublabel: '4 Hydrogen', short: 'Hydrogen' },
  { id: 'bard-mode-option-797f3d0293f288ad', label: 'Deeper analysis', sublabel: '4 Neon', short: 'Neon' },
  { id: 'bard-mode-option-95a4c0abcba24364', label: 'Code & complex work', sublabel: '4 Carbon', short: 'Carbon' }
];
const LEVELS = [['Low', 'Fast and efficient'], ['Medium', 'Balanced depth'], ['High', 'Extra thorough']];
// The picker on a free account, read on 2026-11-18.
const FREE = [
  { label: 'Everyday help', sublabel: '4 Hydrogen', short: 'Hydrogen' },
  { label: 'Solves complex problems', sublabel: '4 Hydrogen Thinking', short: 'Hydrogen Thinking' },
  { label: 'Detailed research', sublabel: '3.1 Pro', short: 'Pro' }
];
const REACT_TOOLS = ['Upload files', 'Add from Drive', 'More uploads', 'Search Google', 'Create images', 'Create videos', 'Create music', 'Canvas'];
const ANGULAR_TOOLS = ['Upload files', 'Add from Drive', 'More uploads', 'Search Google', 'Create image', 'Create video', 'Create music', 'Canvas', 'More tools'];

const ARROW = 'keyboard_arrow_right';

function renderTurns(state) {
  const react = state.ui === 'react';
  const kind = react ? 'canonical' : 'legacy';
  return state.exchanges.map((exchange) => {
    const answered = exchange.answer !== undefined;
    const settled = exchange.status === 'settled';
    return el('div', {
      matches: [branch('exchange', 'canonical')],
      attrs: exchange.id ? { id: exchange.id } : {},
      children: [
        el(react ? 'section' : 'user-query', {
          matches: [branch('user-turn', kind)],
          children: [el('p', { text: exchange.prompt }), el('button', { text: 'Edit prompt' })]
        }),
        ...(!answered ? [] : [el(react ? 'section' : 'model-response', {
          matches: [branch('assistant-turn', kind), ...(react ? [branch('turn-status', kind)] : []), ...(react && settled ? [branch('idle-signal', kind)] : [])],
          attrs: react ? { 'data-turn-status': exchange.status } : {},
          children: react
            ? [el('p', { text: exchange.answer }), el('button', { text: 'Copy response' })]
            : [el('div', { matches: [branch('answer-body', kind)], children: [el('p', { text: exchange.answer })] }),
              ...(settled ? [el('message-actions', { matches: [branch('idle-signal', kind)], text: 'Copy' })] : [])]
        })])
      ]
    });
  });
}

function renderMenus(state) {
  const react = state.ui === 'react';
  const kind = react ? 'canonical' : 'legacy';
  const tag = react ? 'div' : 'gem-menu-item';
  const rows = [];
  const menu = (children) => el('div', { children: [el('div', { matches: [branch('menu', kind)], children })] });
  const selected = state.options[state.selected];
  if (state.menu === 'mode') {
    const options = state.options.map((option, i) => {
      const sublabel = state.quota && option === selected ? 'Limit resets Dec 18, 7:03 AM' : option.sublabel;
      return el(tag, {
        matches: [branch('mode-option', kind)],
        attrs: {
          role: 'menuitemradio',
          ...(option.id ? { 'data-test-id': option.id } : {}),
          'aria-checked': String(option === selected),
          'aria-disabled': String(state.locked.includes(option.label))
        },
        rect: { x: 700, y: 300 + i * 50, w: 200, h: 44 },
        onClick: () => {
          state.optionClicks.push(option.label);
          if (state.locked.includes(option.label)) return;
          state.selected = i;
          if (state.modelResetsLevel) state.level = 'High';
          state.menu = null;
          state.levelsOpen = false;
        },
        children: [
          el('span', { matches: react ? [] : [branch('mode-option-label', kind)], text: option.label }),
          el('span', { matches: react ? [] : [branch('mode-option-sublabel', kind)], text: sublabel }),
          ...(react && option === selected ? [el('span', { text: 'check_circle' })] : [])
        ]
      });
    });
    if (state.level) {
      options.push(el(tag, {
        matches: [branch('effort-trigger', kind), branch('tool-menu-item', kind)],
        attrs: { role: 'menuitem', 'aria-haspopup': 'menu' },
        rect: { x: 700, y: 550, w: 200, h: 44 },
        onClick: () => { state.levelsOpen = true; },
        children: [el('span', { text: 'Thinking level' }), el('span', { text: state.level }), el('span', { text: ARROW })]
      }));
    }
    rows.push(menu(options));
  }
  if (state.menu === 'mode' && state.levelsOpen) {
    rows.push(menu(LEVELS.map(([label, sublabel], i) => el(tag, {
      matches: [branch('effort-option', kind)],
      attrs: { role: 'menuitemradio', 'aria-checked': String(state.level === label) },
      rect: { x: 920, y: 550 + i * 50, w: 200, h: 44 },
      onClick: () => {
        state.optionClicks.push(label);
        if (state.dropLevelClicks) return;
        state.level = label;
        state.menu = null;
        state.levelsOpen = false;
      },
      children: [el('span', { text: label }), el('span', { text: sublabel })]
    }))));
  }
  if (state.menu === 'tools') {
    rows.push(menu(state.tools.map((label, i) => el(tag, {
      matches: [branch('tool-menu-item', kind)],
      attrs: { role: /^(Create|Canvas|Search)/.test(label) ? 'menuitemcheckbox' : 'menuitem', 'aria-checked': 'false' },
      rect: { x: 60, y: 100 + i * 36, w: 224, h: 36 },
      onClick: () => { state.optionClicks.push(label); },
      text: label
    }))));
  }
  return rows;
}

function renderPage(state) {
  if (state.rateChecked) return [el('div', { text: 'About this page' })];
  const react = state.ui === 'react';
  const kind = react ? 'canonical' : 'legacy';
  const selected = state.options[state.selected];
  const toggle = (menu) => () => {
    // A minimized Chrome window takes no clicks.
    if (state.visibilityState === 'hidden') return;
    state.menu = state.menu === menu ? null : menu;
    state.levelsOpen = false;
    if (menu === 'tools') state.inputCreated = true;
  };
  const rows = renderTurns(state);
  rows.push(el('div', {
    matches: [branch('composer', kind)],
    attrs: react ? { 'aria-label': 'Ask Gemini' } : {},
    text: state.composerText,
    rect: { x: 100, y: 600, w: 400, h: 40 }
  }));
  if (state.composerText.trim()) {
    rows.push(el('button', { matches: [branch('send-button', 'legacy')], rect: { x: 520, y: 600, w: 30, h: 30 }, onClick: () => state.onSend() }));
  }
  if (state.stop) rows.push(el('button', { matches: [branch('stop-button', 'legacy')], rect: { x: 560, y: 600, w: 30, h: 30 } }));
  const short = `${selected.short}${react && state.level ? ` ${state.level}` : ''}`;
  rows.push(el('button', {
    matches: [branch('mode-trigger', 'canonical')],
    attrs: { 'aria-expanded': String(state.menu === 'mode'), ...(react ? { 'aria-label': `Selected model: ${short}` } : { 'aria-label': 'Open mode picker' }) },
    rect: { x: 700, y: 640, w: 120, h: 30 },
    onClick: toggle('mode'),
    children: [el('span', { matches: react ? [] : [branch('mode-trigger-label', kind)], text: short }), el('span', { text: 'keyboard_arrow_down' })]
  }));
  rows.push(el('button', { matches: [branch('tools-menu-button', kind)], rect: { x: 60, y: 640, w: 30, h: 30 }, onClick: toggle('tools') }));
  if (state.inputCreated) {
    rows.push(el('input', {
      attrs: { type: 'file' },
      matches: [branch('file-input', kind)],
      hidden: true,
      props: { multiple: true, set files(list) { for (const file of list) state.chips.push(file.name); } }
    }));
  }
  for (const chip of state.chips) rows.push(el('uploader-file-preview', { matches: [branch('attachment-item', kind)], text: chip }));
  return [...rows, ...renderMenus(state)];
}

const NEW_EXCHANGE = '25fe1542ccb90fae';
const FRESH_URL = 'https://gemini.google.com/app';
const ANSWER_STEPS = [
  { },
  { answer: 'Thinking...', status: 'streaming', stop: true },
  { answer: 'Part of', status: 'streaming', stop: true },
  { answer: 'The new answer.', status: 'settled', stop: false }
];

// One Gemini tab. `ui` picks the page generation; after Send, each reading of
// the turns plays the next step of the answer, and a step with holdMs stays
// that long.
function makeGemini({ ui = 'react', plan = 'ultra', url = FRESH_URL, exchanges = [], steps = ANSWER_STEPS, ...overrides } = {}) {
  const state = {
    ui,
    options: plan === 'ultra' ? ULTRA : FREE,
    selected: plan === 'ultra' ? 2 : 0,
    level: plan === 'ultra' ? 'High' : null,
    tools: ui === 'react' ? REACT_TOOLS : ANGULAR_TOOLS,
    menu: null, levelsOpen: false, quota: false, locked: [], optionClicks: [], modelResetsLevel: false, dropLevelClicks: false,
    saved: exchanges, exchanges: [], chips: [], inputCreated: false,
    composerText: '', selectAll: false, stop: false, sent: 0, steps: [...steps],
    onSend: () => {
      state.exchanges.push({ id: state.exchangeId === undefined ? NEW_EXCHANGE : state.exchangeId, prompt: state.composerText });
      state.composerText = '';
      state.sent += 1;
    },
    ...overrides
  };
  const page = createFakePage({
    state,
    render: renderPage,
    url,
    onNavigate: (next, fake) => {
      if (state.rateCheck) {
        state.rateChecked = true;
        fake.url = 'https://www.google.com/sorry/index?continue=https://gemini.google.com/app';
        return;
      }
      if (state.servedUrl) fake.url = state.servedUrl;
      state.exchanges = /\/app\/[0-9a-f]+$/.test(next) ? state.saved.map((item) => ({ ...item })) : [];
    },
    onEvaluate: (js) => {
      if (!js.includes('lastUserExchangeId')) return;
      if (!state.sent || !state.steps.length) return;
      const { stop = false, holdMs = 0, ...step } = state.steps[0];
      Object.assign(state.exchanges.at(-1), step);
      state.stop = stop;
      state.stepStartedAt ??= Date.now();
      if (Date.now() - state.stepStartedAt < holdMs) return;
      state.steps.shift();
      state.stepStartedAt = null;
      if (!state.steps.length) state.onAnswered?.(state);
    }
  });
  page.sendKey = ((sendKey) => async (key, options) => {
    if (key === 'Enter' && options?.modifiers?.includes('shift')) {
      state.composerText += '\n';
      return;
    }
    if (key === 'Escape' && state.levelsOpen) {
      state.levelsOpen = false;
      if (state.escapeClosesOne) return;
    }
    await sendKey(key, options);
  })(page.sendKey);
  return { state, page };
}

const coreFor = (page, extra = {}) => new ProviderCore({ page, adapter: geminiAdapter, timings: FAST, ...extra });
const ask = (page, options = {}, extra = {}) => coreFor(page, extra).query({ prompt: 'probe', timeoutMs: 2_000, ...options });

// Nothing was typed or sent, and no menu was left open.
function assertUntouched(state) {
  assert.equal(state.composerText, '');
  assert.equal(state.sent, 0);
  assert.equal(state.menu, null);
}

const SETTLED = { status: 'settled' };
const OLD = [
  { id: 'aaaaaaaaaaaaaaa1', prompt: 'first question', answer: 'First answer.', ...SETTLED },
  { id: 'aaaaaaaaaaaaaaa2', prompt: 'second question', answer: 'Second answer.', ...SETTLED }
];

test('gemini adapter: the profile has every required anchor, tries the React page first, and the adapter meets the core contract', () => {
  for (const anchorId of PROVIDER_REQUIRED_ANCHORS) assert.ok(geminiAdapter.profile.selectorsFor(anchorId).length, anchorId);
  assert.equal(geminiAdapter.selectors.userTurn[0], 'section[data-test-id="user-query"]');
  assert.deepEqual(geminiAdapter.selectors.assistantTurn, ['section[data-test-id="model-response"]', 'model-response']);
  assert.equal(validateProviderAdapter(geminiAdapter), geminiAdapter);
  assert.equal(validateProviderAdapter(createGeminiAdapter()).id, 'gemini');
  assert.deepEqual(Object.keys(geminiAdapter.capabilities).sort(), ['conversationArtifacts', 'conversationList', 'imageGen']);
  assert.deepEqual(Object.keys(GEMINI_MODE_INTENTS), ['fast', 'thinking', 'pro', 'deeper', 'code']);
});

test('gemini adapter: options on the React page are the four models, the Thinking levels and the tools, and reading them changes nothing', async () => {
  const { state, page } = makeGemini();
  const options = await coreFor(page).listProviderOptions();
  assert.deepEqual(options.models.map((item) => [item.label, item.sublabel, item.selected]), [
    ['Auto', 'Adapts to your needs', false],
    ['Everyday help', '4 Hydrogen', false],
    ['Deeper analysis', '4 Neon', true],
    ['Code & complex work', '4 Carbon', false]
  ]);
  assert.ok(options.models.every((item) => item.group === 'primary' && item.impliedSurface === 'chat' && item.supportsFast === false));
  assert.deepEqual(options.efforts.map((item) => [item.label, item.selected]), [['Low', false], ['Medium', false], ['High', true]]);
  // The submenu shows the selected model's levels and no other model's.
  assert.deepEqual(options.models[2].compatibleEfforts.map((item) => item.label), ['Low', 'Medium', 'High']);
  assert.equal(options.models[1].compatibleEfforts, 'unknown');
  assert.deepEqual(options.surfaces, [{ id: 'chat', label: 'Chat', active: true, supported: true }]);
  assert.deepEqual(options.tools, [
    { id: 'create-images', label: 'Create images', supported: true, active: false },
    { id: 'canvas', label: 'Canvas', supported: false, active: false }
  ]);
  assert.deepEqual([options.current.model, options.current.effort, options.current.surface, options.current.rawLabel], ['Deeper analysis', 'High', 'chat', 'Neon High']);
  assert.deepEqual(state.optionClicks, []);
  assertUntouched(state);
});

test('gemini adapter: a picker the person had open is open again after the options are read', async () => {
  const { state, page } = makeGemini({ menu: 'mode' });
  await coreFor(page).listProviderOptions();
  assert.equal(state.menu, 'mode');
  assert.equal(state.levelsOpen, false);
  assert.deepEqual(state.optionClicks, []);
});

test('gemini adapter: an Escape that closes only the submenu is followed by one that closes the picker', async () => {
  const { state, page } = makeGemini({ escapeClosesOne: true });
  await coreFor(page).listProviderOptions();
  assertUntouched(state);
});

test('gemini adapter: options on the Angular page of a free account have no Thinking level', async () => {
  const { state, page } = makeGemini({ ui: 'angular', plan: 'free' });
  const options = await coreFor(page).listProviderOptions();
  assert.deepEqual(options.models.map((item) => item.label), ['Everyday help', 'Solves complex problems', 'Detailed research']);
  assert.deepEqual(options.efforts, []);
  assert.deepEqual(options.models[0].compatibleEfforts, []);
  assert.deepEqual(options.tools.map((item) => item.label), ['Create image', 'Canvas']);
  assertUntouched(state);
});

test('gemini adapter: a model name and a Thinking level are selected, confirmed before Send and confirmed again after the answer', async () => {
  const { state, page } = makeGemini({ selected: 1, modelResetsLevel: true });
  const result = await ask(page, { modelIntent: '4 Neon', effort: 'medium' });
  assert.deepEqual(state.optionClicks, ['Deeper analysis', 'Medium']);
  assert.deepEqual([state.options[state.selected].label, state.level], ['Deeper analysis', 'Medium']);
  assert.equal(result.text, 'The new answer.');
  const { confirmed, model, modelName, effort, rawLabel } = result.meta.confirmedPicker;
  assert.deepEqual({ confirmed, model, modelName, effort, rawLabel }, { confirmed: true, model: 'Deeper analysis', modelName: '4 Neon', effort: 'Medium', rawLabel: 'Neon Medium' });
  assert.deepEqual(result.meta.pickerVerification.model, {
    requested: '4 Neon', confirmedBeforeSend: 'Deeper analysis', afterAnswer: 'Deeper analysis', status: 'composer_confirmed', source: 'mode-picker-menu-after-answer'
  });
  assert.deepEqual(result.meta.pickerVerification.effort, {
    requested: 'medium', confirmedBeforeSend: 'Medium', afterAnswer: 'Medium', status: 'composer_confirmed', source: 'mode-picker-menu-after-answer'
  });
  assert.equal('degradedFrom' in result.meta, false);
  assert.equal(result.meta.completionEvidence.source, 'assistant-node');
});

test('gemini adapter: the mode intent "deeper" selects its purpose on both page generations', async () => {
  for (const ui of ['react', 'angular']) {
    const { state, page } = makeGemini({ ui, options: ULTRA.map(({ id, ...option }) => (ui === 'react' ? { id, ...option } : option)), selected: 1 });
    const result = await ask(page, { modeIntent: 'deeper' });
    assert.equal(state.options[state.selected].label, 'Deeper analysis', ui);
    assert.equal(result.meta.pickerVerification.model.status, 'composer_confirmed', ui);
    assert.equal(result.text, 'The new answer.', ui);
  }
});

test('gemini adapter: an unknown mode intent is refused before any page work', async () => {
  for (const modeIntent of ['deep-research', 'extended-pro', 'constructor']) {
    const { page } = makeGemini();
    await assert.rejects(ask(page, { modeIntent }), (error) => error.code === 'mode_intent_unsupported' && error.data.supported.includes('deeper'));
    assert.equal(page.navigations.length, 0);
  }
});

test('gemini adapter: a selection already in place is confirmed without clicking an option', async () => {
  const { state, page } = makeGemini();
  const result = await ask(page, { modelIntent: 'Deeper analysis', effort: 'HIGH' });
  assert.deepEqual(state.optionClicks, []);
  assert.equal(result.meta.confirmedPicker.effort, 'High');
});

test('gemini adapter: a missing and a disabled model are refused with what the menu offers, and the composer is untouched', async () => {
  const missing = makeGemini();
  await assert.rejects(ask(missing.page, { modeIntent: 'pro' }), (error) => error.code === 'model_intent_unsupported' &&
    error.data.reason === 'option_not_found' && error.data.availableOptions.models.some((item) => item.label === 'Deeper analysis' && item.sublabel === '4 Neon'));
  assertUntouched(missing.state);

  const disabled = makeGemini({ locked: ['Code & complex work'] });
  await assert.rejects(ask(disabled.page, { modelIntent: '4 Carbon' }), (error) => error.code === 'model_intent_unsupported' && error.data.reason === 'option_disabled');
  assertUntouched(disabled.state);
});

test('gemini adapter: a Thinking level on an account without one is refused, and so is a level the menu does not have', async () => {
  for (const ui of ['react', 'angular']) {
    const free = makeGemini({ ui, plan: 'free' });
    await assert.rejects(ask(free.page, { effort: 'high' }), (error) => error.code === 'effort_intent_unsupported' &&
      error.data.reason === 'effort_not_offered' && error.data.availableOptions.efforts.length === 0 && error.data.availableOptions.models.length === 3);
    assertUntouched(free.state);
  }
  const ultra = makeGemini();
  await assert.rejects(ask(ultra.page, { effort: 0 }), (error) => error.code === 'effort_intent_unsupported' &&
    error.data.requested === 0 && error.data.availableOptions.efforts.map((item) => item.label).join() === 'Low,Medium,High');
  assertUntouched(ultra.state);
});

test('gemini adapter: a level click the page drops fails the confirmation instead of sending', async () => {
  const { state, page } = makeGemini({ dropLevelClicks: true });
  await assert.rejects(ask(page, { effort: 'low' }), (error) => error.code === 'picker_confirmation_failed' &&
    error.data.reason === 'selection_not_confirmed' && error.data.axis === 'effort');
  assertUntouched(state);
});

test('gemini adapter: the Work surface, Fast and Deep Research are refused before the composer is touched', async () => {
  for (const [options, code] of [[{ surface: 'work' }, 'surface_incompatible_with_model'], [{ fast: true }, 'fast_toggle_unsupported']]) {
    const { state, page } = makeGemini({ escapeClosesOne: true });
    await assert.rejects(ask(page, options), (error) => error.code === code && error.data.availableOptions.models.length === 4);
    assertUntouched(state);
  }
  const research = makeGemini();
  await assert.rejects(ask(research.page, { research: true }), /research_requires_chatgpt/);
  assert.equal(research.page.navigations.length, 0);
  await assert.rejects(
    geminiAdapter.picker.applySelection(contextFor(research.page), { model: null, effort: null, surface: null, fast: null }, { research: true }),
    (error) => error.code === 'research_requires_chatgpt' && error.data.availableOptions.models.length === 4
  );

  // What Gemini already is needs no refusal; fast: false records honest no_fast_control provenance.
  const plain = makeGemini();
  const result = await ask(plain.page, { surface: 'chat', fast: false });
  assert.equal(result.meta.pickerVerification.surface.status, 'composer_confirmed');
  assert.deepEqual(result.meta.pickerVerification.fast, {
    requested: false,
    actual: false,
    confirmedBeforeSend: false,
    afterAnswer: false,
    status: 'unverified',
    source: 'no_fast_control'
  });
});

function contextFor(page) {
  const core = coreFor(page);
  const ctx = {
    core, page, timings: core.timings, profileNamespace: 'profile-main',
    evalScript: (fn, args) => core.evalScript(fn, args),
    clickRect: (rect) => core.clickRect(rect),
    emitProgress: async () => {},
    throwIfStopRequested: () => {},
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  };
  ctx.waitFor = (read, accept, options) => waitFor(ctx, read, accept, options);
  return ctx;
}

test('gemini adapter: a quota notice in the model line is not a downgrade', async () => {
  const { page } = makeGemini({ onAnswered: (state) => { state.quota = true; } });
  const result = await ask(page, { modelIntent: '4 Neon', effort: 'high' });
  assert.equal(result.meta.pickerVerification.model.status, 'composer_confirmed');
  assert.equal(result.meta.pickerVerification.model.afterAnswer, 'Deeper analysis');
  assert.equal('degradedFrom' in result.meta, false);
});

test('gemini adapter: a model or a level that changed by the time the answer is in is reported per axis', async () => {
  const model = makeGemini({ onAnswered: (state) => { state.selected = 1; } });
  const changedModel = await ask(model.page, { modeIntent: 'deeper', effort: 'high' });
  assert.equal(changedModel.meta.pickerVerification.model.status, 'mismatch');
  assert.equal(changedModel.meta.pickerVerification.effort.status, 'composer_confirmed');
  assert.deepEqual(Object.keys(changedModel.meta.degradedFrom), ['model']);

  const level = makeGemini({ onAnswered: (state) => { state.level = 'Low'; } });
  const changedLevel = await ask(level.page, { modeIntent: 'deeper', effort: 'high' });
  assert.deepEqual(changedLevel.meta.degradedFrom.effort.afterAnswer, 'Low');
});

test('gemini adapter: a page that will not open its menu after the answer still gives the answer', async () => {
  const { page } = makeGemini({ onAnswered: (state) => { state.visibilityState = 'hidden'; } });
  const result = await ask(page, { modeIntent: 'deeper' });
  assert.equal(result.text, 'The new answer.');
  // The closed trigger still names the selection it named before Send.
  assert.deepEqual([result.meta.pickerVerification.model.status, result.meta.pickerVerification.model.source], ['composer_confirmed', 'mode-picker-trigger-after-answer']);
});

test('gemini adapter: a model that changes while the prompt is typed stops the send', async () => {
  for (const ui of ['react', 'angular']) {
    const { state, page } = makeGemini({ ui, options: ui === 'react' ? ULTRA : ULTRA.map(({ id, ...option }) => option) });
    page.insertText = ((insertText) => async (text) => { state.selected = 1; await insertText(text); })(page.insertText);
    await assert.rejects(ask(page, { modeIntent: 'deeper' }), (error) => error.code === 'picker_confirmation_failed' &&
      error.data.reason === 'model_changed_before_send' && error.submissionStage === 'not_submitted');
    assert.equal(state.sent, 0);
  }
});

test('gemini adapter: a menu that does not open on a hidden tab says the tab is hidden', async () => {
  const { state, page } = makeGemini({ visibilityState: 'hidden' });
  const isHidden = (error) => error.code === 'picker_confirmation_failed' && error.data.reason === 'mode_menu_not_opened' && error.data.pageVisibility === 'hidden';
  await assert.rejects(ask(page, { modeIntent: 'deeper' }), isHidden);
  await assert.rejects(coreFor(page).listProviderOptions(), isHidden);
  assertUntouched(state);

  const shown = makeGemini();
  shown.page.mouseUp = async () => {};
  await assert.rejects(ask(shown.page, { modeIntent: 'deeper' }), (error) => error.data.reason === 'mode_menu_not_opened' && !('pageVisibility' in error.data));
});

test('gemini adapter: a second account\'s conversation is continued in its own slot, and only the new exchange is the answer', async () => {
  const chatUrl = 'https://gemini.google.com/u/1/app/0123456789abcdef';
  const { state, page } = makeGemini({ exchanges: OLD });
  const mutations = [];
  const result = await ask(page, { chatUrl, expectedProfileScopeId: 'profile-main:acct-1' }, { onMutationStart: (event) => mutations.push(event.identityKey) });
  assert.deepEqual(page.navigations, [chatUrl]);
  assert.deepEqual(mutations, ['gemini/profile-main:acct-1/0123456789abcdef']);
  assert.equal(result.text, 'The new answer.');
  assert.deepEqual(result.meta.answerProof, {
    basis: 'exchange-id', exchangeId: NEW_EXCHANGE, providerMessageId: `${NEW_EXCHANGE}:assistant`, previousExchangeId: 'aaaaaaaaaaaaaaa2'
  });
  assert.equal(result.meta.providerMessageId, `${NEW_EXCHANGE}:assistant`);
  assert.equal(result.meta.promptDelivery.complete, true);
  assert.equal(state.sent, 1);
});

test('gemini adapter: another account slot, another conversation or a lost conversation is refused before Send', async () => {
  const chatUrl = 'https://gemini.google.com/u/1/app/0123456789abcdef';
  const wrongScope = makeGemini({ exchanges: OLD });
  await assert.rejects(ask(wrongScope.page, { chatUrl, expectedProfileScopeId: 'profile-main:acct-0' }), /conversation_scope_mismatch/);
  assert.equal(wrongScope.page.navigations.length, 0);
  for (const [servedUrl, reason] of [
    ['https://gemini.google.com/app/0123456789abcdef', 'account_slot_mismatch'],
    ['https://gemini.google.com/u/1/app/fedcba9876543210', 'conversation_id_mismatch'],
    ['https://gemini.google.com/u/1/app', 'conversation_not_served']
  ]) {
    const { state, page } = makeGemini({ exchanges: OLD, servedUrl });
    await assert.rejects(ask(page, { chatUrl }), (error) => error.code === 'conversation_scope_mismatch' && error.data.reason === reason);
    assertUntouched(state);
  }
});

test('gemini adapter: an old exchange that loads late is never taken for the new answer', async () => {
  const late = { id: 'aaaaaaaaaaaaaaa3', prompt: 'third question', answer: 'Third answer.', ...SETTLED };
  const { state, page } = makeGemini({ exchanges: OLD });
  // It appears while the prompt is typed, after the turns were counted, and is
  // the last finished answer on the page for a while after Send.
  page.insertText = ((insertText) => async (text) => {
    state.exchanges.push(late);
    await insertText(text);
  })(page.insertText);
  state.onSend = () => {
    state.composerText = '';
    state.sent += 1;
    state.stop = true;
  };
  state.steps = [{ stop: true }, { holdMs: 60 }, ...ANSWER_STEPS];
  const mount = page.evaluate;
  page.evaluate = async (js) => {
    if (state.sent && state.steps.length === ANSWER_STEPS.length && state.exchanges.at(-1).id === late.id) {
      state.exchanges.push({ id: NEW_EXCHANGE, prompt: 'probe' });
    }
    return await mount(js);
  };
  const result = await ask(page, { chatUrl: 'https://gemini.google.com/app/0123456789abcdef' });
  assert.equal(result.text, 'The new answer.');
  assert.equal(result.meta.answerProof.exchangeId, NEW_EXCHANGE);
});

test('gemini adapter: a prompt of several lines is typed with keys both browser backends know', async () => {
  const { state, page } = makeGemini();
  const result = await ask(page, { prompt: 'line one\n\nline three' });
  assert.equal(state.exchanges[0].prompt, 'line one\n\nline three');
  assert.equal(result.meta.typing.attempts, 1);

  // What the real Chrome backend gives the page for each key typed.
  const sent = [];
  const { page: tab } = await chromeTab((method, params) => { if (params.type === 'keyDown') sent.push([params.key, params.windowsVirtualKeyCode]); });
  for (const key of new Set(page.keys.map((item) => item.split('+').at(-1)).concat('Enter'))) await tab.sendKey(key);
  assert.ok(sent.length >= 3 && sent.every(([key, code]) => key && code > 0), JSON.stringify(sent));
});

async function chromeTab(onSend) {
  const backend = new ChromeCdpBrowserBackend({ stateDir: os.tmpdir() });
  backend.started = true;
  backend.client = {
    connected: true,
    ws: {},
    on: () => () => {},
    send: async (method, params = {}) => {
      onSend(method, params);
      if (method === 'Target.createTarget') return { targetId: 'target-1' };
      if (method === 'Target.attachToTarget') return { sessionId: 'session-1' };
      if (method === 'Browser.getWindowForTarget') return { windowId: 1 };
      return {};
    }
  };
  return await backend.createSession({ url: FRESH_URL });
}

test('gemini adapter: a prompt that goes out while it is still being typed is reported as sent early', async () => {
  const { state, page } = makeGemini();
  // The page sends on Shift+Enter instead of adding a line.
  page.sendKey = ((sendKey) => async (key, options = {}) => {
    if (key === 'Enter') state.onSend();
    else await sendKey(key, options);
  })(page.sendKey);
  await assert.rejects(ask(page, { prompt: 'line one\nline two' }), (error) => error.code === 'prompt_sent_early' && error.submissionStage === 'submission_observed');
});

test('gemini adapter: which answer is new', () => {
  const baseline = { exchangeIds: ['a'.repeat(16)], userTurns: 1, assistantTurns: 1 };
  const reading = (exchangeId, extra = {}) => ({ lastRole: 'assistant', userTurns: 2, assistantTurns: 2, lastAssistant: { exchangeId }, ...extra });
  assert.equal(isNewAssistantTurn(reading('b'.repeat(16)), baseline).isNew, true);
  assert.equal(isNewAssistantTurn(reading('a'.repeat(16)), baseline).isNew, false);
  assert.equal(isNewAssistantTurn(reading('b'.repeat(16), { lastRole: 'user' }), baseline).isNew, false);
  // Known ids and an answer without one: the server has not named it yet.
  assert.equal(isNewAssistantTurn(reading(null), baseline).isNew, false);
  const unnamed = { exchangeIds: [], userTurns: 1, assistantTurns: 1 };
  assert.equal(isNewAssistantTurn(reading(null), unnamed).proof.basis, 'turn-count');
  assert.equal(isNewAssistantTurn(reading(null, { userTurns: 1 }), unnamed).isNew, false);
  assert.equal(isNewAssistantTurn({ lastRole: null, lastAssistant: null }, baseline).isNew, false);
});

test('gemini adapter: Stop at the sending notification prevents the click', async () => {
  const { state, page } = makeGemini();
  const core = coreFor(page);
  await assert.rejects(core.query({
    prompt: 'Stop before input',
    onProgress: async ({ phase }) => {
      if (phase === 'sending') await core.requestStop();
    }
  }), { message: 'query_aborted' });
  assert.equal(state.sent, 0);
});

test('gemini adapter: a fresh chat checks the served account slot before typing', async () => {
  const { state, page } = makeGemini({ url: 'https://gemini.google.com/u/1/app' });
  await assert.rejects(ask(page, { expectedProfileScopeId: 'profile-work:acct-0' }), { code: 'conversation_scope_mismatch' });
  assertUntouched(state);
});

test('gemini adapter: a page without exchange ids completes a fresh chat by its turn counts', async () => {
  const { page } = makeGemini({ ui: 'angular', plan: 'free', exchangeId: null });
  const result = await ask(page);
  assert.equal(result.text, 'The new answer.');
  assert.equal(result.meta.answerProof.basis, 'turn-count');
  assert.equal(result.meta.providerMessageId, null);
});

test('gemini adapter: an answer is complete only when its turn is settled, no stop control shows and its text holds still', async () => {
  const { page } = makeGemini({
    steps: [
      { answer: 'Half an ans', status: 'streaming', holdMs: 60 },
      { answer: 'Half an answer.', status: 'settled', stop: true, holdMs: 60 },
      // Settled for a moment only: the text still changes.
      { answer: 'Half an answer. The', status: 'settled' },
      { answer: 'Half an answer. The rest.', status: 'settled' }
    ]
  });
  const result = await ask(page);
  assert.equal(result.text, 'Half an answer. The rest.');
});

test('gemini adapter: an answer that ends in a status other than settled times out at the deadline instead of holding the run', async () => {
  const { page } = makeGemini({ steps: [{ answer: 'You stopped this response', status: 'cancelled', stop: false }] });
  const startedAt = Date.now();
  await assert.rejects(ask(page, { timeoutMs: 100 }, { timings: { ...FAST, hardResponseMs: 5_000 } }), /timeout_waiting_for_response/);
  assert.ok(Date.now() - startedAt < 2_000);
});

test('gemini adapter: a send while the page is still answering is refused', async () => {
  const { state, page } = makeGemini({ exchanges: OLD, stop: true });
  await assert.rejects(ask(page, { chatUrl: 'https://gemini.google.com/app/0123456789abcdef' }), /already_generating/);
  assertUntouched(state);
});

test('gemini adapter: a fresh chat that shows turns or an earlier draft\'s files is refused', async () => {
  const turns = makeGemini();
  turns.page.navigate = async () => { turns.state.exchanges = [...OLD]; };
  await assert.rejects(ask(turns.page), (error) => error.code === 'fresh_chat_unavailable' && error.data.assistantTurns === 2);
  const draft = makeGemini({ ui: 'angular', plan: 'free', chips: ['old.pdf'] });
  await assert.rejects(ask(draft.page), (error) => error.code === 'fresh_chat_unavailable' && error.data.draftAttachments.join() === 'old.pdf');
  assertUntouched(draft.state);
});

test('gemini adapter: files go into the input the tools menu creates, and the menu is closed before typing', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gemini-adapter-'));
  const file = path.join(dir, 'brief.pdf');
  await fs.writeFile(file, 'synthetic pdf');
  for (const ui of ['react', 'angular']) {
    const { state, page } = makeGemini({ ui, plan: 'free' });
    page.insertText = ((insertText) => async (text) => { state.menuAtTyping = state.menu; await insertText(text); })(page.insertText);
    const result = await ask(page, { attachments: [file] });
    assert.deepEqual(state.chips, ['brief.pdf'], ui);
    assert.equal(state.menuAtTyping, null, ui);
    assert.deepEqual(result.meta.attachments.map((item) => [item.name, item.matchedBy]), [['brief.pdf', 'name']], ui);
  }
  await fs.rm(dir, { recursive: true });
});

test('gemini adapter: an attachment that disappears while the prompt is typed stops the send', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gemini-adapter-'));
  const file = path.join(dir, 'brief.pdf');
  await fs.writeFile(file, 'synthetic pdf');
  const { state, page } = makeGemini({ ui: 'angular', plan: 'free' });
  page.insertText = ((insertText) => async (text) => { state.chips = []; await insertText(text); })(page.insertText);
  await assert.rejects(ask(page, { attachments: [file] }), (error) => error.code === 'attachment_not_shown' && error.submissionStage === 'not_submitted');
  assert.equal(state.sent, 0);
  await fs.rm(dir, { recursive: true });
});

test('gemini adapter: Google\'s rate-check page is a captcha block', async () => {
  const { page } = makeGemini({ rateCheck: true });
  const blocked = [];
  await assert.rejects(
    ask(page, { timeoutMs: 100 }, { onBlocked: async (state) => blocked.push(state.kind) }),
    (error) => error.message === 'timeout_waiting_for_prompt' && error.data.kind === 'captcha' && error.data.indicators.blockedUrl === true
  );
  assert.deepEqual(blocked, ['captcha']);
});

test('gemini adapter: what an error quotes from the page keeps no signed address', () => {
  const signed = 'https://lh3.googleusercontent.com/gg-dl/AIJ2gl-secret=s2720?sig=abcdef0123456789';
  const { data } = geminiError('attachment_upload_failed', { detail: `Could not read ${signed}`, shown: [{ name: signed }] });
  assert.doesNotMatch(JSON.stringify(data), /sig=|AIJ2gl/);
  assert.match(data.detail, /^Could not read /);
});

test('gemini adapter: a project address is refused, since Gemini has none', async () => {
  const { page } = makeGemini();
  await assert.rejects(ask(page, { projectUrl: 'https://gemini.google.com/app/0123456789abcdef' }), (error) => error.code === 'invalid_provider_url' && error.data.reason === 'projects_unsupported');
  assert.equal(page.navigations.length, 0);
});

test('gemini adapter: stop presses the page\'s stop control', async () => {
  let pressed = 0;
  const page = createFakePage({
    state: {},
    render: () => [el('button', { matches: [branch('stop-button', 'legacy')], onClick: () => { pressed += 1; } })],
    url: FRESH_URL
  });
  assert.deepEqual(await coreFor(page).requestStop(), { ok: true, requested: true, clicked: true });
  assert.equal(pressed, 1);
});
