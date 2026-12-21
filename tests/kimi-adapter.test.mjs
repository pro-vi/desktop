import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ProviderCore, validateProviderAdapter, waitFor } from '../provider-core.mjs';
import { parsePickerRequest } from '../picker-contract.mjs';
import { createKimiAdapter, evaluateKimiTurnProgression, kimiAdapter } from '../providers/kimi/adapter.mjs';
import { hashTurnText } from '../providers/kimi/capture.mjs';
import { KIMI_MODE_INTENTS } from '../providers/kimi/picker.mjs';
import { createFakePage, el, FAST_TIMINGS } from './fixtures/provider-fake-dom.mjs';

const profile = JSON.parse(await fs.readFile(new URL('../providers/kimi/profile.json', import.meta.url), 'utf8'));
const sel = (anchorId) => profile.anchors.find((anchor) => anchor.id === anchorId).branches[0].selector;

const CHAT_AI = 'https://www.kimi.ai/chat/d5119f544a4282b90a070001';
const CHAT_COM = 'https://www.kimi.com/chat/d5119f544a4282b90a070001';
const REFUSAL = 'Too many people are chatting with Kimi; a subscription will grant you priority access.';
const PRIMARY = [
  { label: 'K3.1 Pro', key: 'k3d1-agent' },
  { label: 'K2.8 Preview', key: 'k28-agent-preview' },
  { label: 'Instant', key: 'k28-instant' }
];

const user = (text, files = []) => ({ role: 'user', text, files });
const answer = (text, extra = {}) => ({ role: 'assistant', text, idle: true, ...extra });

// A Kimi page. Every element answers to the canonical selector of its profile
// anchor, and Send and Stop are one element.
function renderKimi(state, page) {
  const rows = [];
  for (const turn of state.turns) {
    if (turn.role === 'user') {
      rows.push(el('div', {
        matches: [sel('user-turn')],
        children: [
          ...(turn.files || []).map((file) => el('div', { matches: [sel('turn-attachment-item')], text: file })),
          el('div', { text: turn.text })
        ]
      }));
      continue;
    }
    rows.push(el('div', {
      matches: [sel('assistant-turn')],
      children: [
        ...(turn.thinking ? [el('div', { matches: [sel('answer-exclude')], children: [el('div', { matches: [sel('answer-body')], text: turn.thinking })] })] : []),
        ...(turn.search ? [renderSearch(state, turn.search)] : []),
        ...(turn.text ? [el('div', { matches: [sel('answer-body')], text: turn.text })] : []),
        ...(turn.idle ? [el('div', {
          matches: [sel('idle-signal')],
          children: turn.references ? [el('div', { matches: [sel('reference-toggle')], rect: { x: 400, y: 520, w: 80, h: 20 }, onClick: () => { state.panelOpen = true; }, text: 'Reference' })] : []
        })] : [])
      ]
    }));
    if (turn.references && state.panelOpen) {
      rows.push(el('div', {
        matches: [sel('source-panel')],
        children: turn.references.map((ref) => el('a', { matches: [sel('source-item')], attrs: { href: ref.url }, text: ref.title }))
      }));
    }
  }
  if (state.notice) rows.push(el('div', { matches: [sel('blocking-notice')], text: state.notice }));
  rows.push(el('div', { matches: [sel('composer')], text: state.composerText, rect: { x: 100, y: 600, w: 400, h: 40 } }));
  const hasText = !!state.composerText.trim();
  rows.push(el('div', {
    matches: [sel('send-button'), ...(state.stop ? [sel('stop-button')] : hasText ? [] : [sel('send-disabled')])],
    rect: { x: 520, y: 600, w: 30, h: 30 },
    onClick: () => {
      if (state.stop) { state.stopClicks += 1; state.stop = false; return; }
      if (!hasText) return;
      state.sent += 1;
      state.onSend(state, page);
    }
  }));
  rows.push(el('input', {
    attrs: { type: 'file' },
    matches: [sel('file-input')],
    hidden: true,
    props: { multiple: true, set files(list) { for (const file of list) state.chips.push(file.name); } }
  }));
  // A file list elsewhere on the page, with the same card and delete classes.
  state.foreignCards.forEach((card, i) => rows.push(el('div', {
    matches: [sel('attachment-item')],
    rect: { x: 700, y: 100 + i * 80, w: 200, h: 70 },
    text: card,
    children: [el('div', { matches: [sel('attachment-remove')], rect: { x: 880, y: 105 + i * 80, w: 14, h: 14 }, onClick: () => { state.foreignDeleted += 1; } })]
  })));
  if (state.chips.length) {
    rows.push(el('div', {
      matches: [sel('attachment-area')],
      children: state.chips.map((chip, i) => {
        const box = { x: 100 + i * 210, y: 400, w: 200, h: 70 };
        const inBox = (point) => !!point && point[0] >= box.x && point[0] <= box.x + box.w && point[1] >= box.y && point[1] <= box.y + box.h;
        return el('div', {
          matches: [sel('attachment-item')],
          rect: box,
          text: chip,
          children: [el('div', {
            matches: [sel('attachment-remove')],
            rect: { x: box.x + 180, y: box.y + 5, w: 14, h: 14 },
            // The delete control works only once the pointer has rested on the
            // chip, before the click's own move.
            onClick: () => { if (inBox(page.moves[page.moves.length - 2])) state.chips.splice(i, 1); }
          })]
        });
      })
    }));
  }
  rows.push(el('div', {
    matches: [sel('mode-trigger')],
    rect: { x: 100, y: 560, w: 120, h: 30 },
    onClick: () => { state.menu = state.menu ? null : 'main'; },
    children: [
      el('span', { matches: [sel('mode-trigger-model')], text: state.model }),
      // innerText of an element that is not rendered is its full text, so a
      // hidden label reads "High" unless visibility is checked.
      el('span', { matches: [sel('mode-trigger-effort')], text: state.effort, hidden: state.effortHidden, props: state.effortHidden ? { innerText: state.effort } : {} })
    ]
  }));
  if (state.menu) {
    PRIMARY.forEach((model, i) => rows.push(el('button', {
      matches: [sel('mode-option')],
      attrs: { 'data-moon-key': model.key, 'aria-checked': String(state.model === model.label), ...(state.disabled.includes(model.label) ? { 'aria-disabled': 'true' } : {}) },
      rect: { x: 100, y: 200 + i * 40, w: 200, h: 36 },
      onClick: () => state.chooseModel(model.label),
      children: [el('span', { matches: [sel('mode-option-label')], text: model.label }), el('span', { text: ' for hard problems' })]
    })));
    rows.push(el('button', { matches: [sel('mode-more')], rect: { x: 100, y: 330, w: 200, h: 30 }, onClick: () => { state.menu = 'more'; }, text: 'More models' }));
    if (state.hasEffortMenu) rows.push(el('button', { matches: [sel('mode-effort-item')], rect: { x: 100, y: 370, w: 200, h: 30 }, onClick: () => { state.menu = 'effort'; }, text: 'Thinking effort' }));
    if (state.menu === 'more') rows.push(el('button', { matches: [sel('mode-more-option')], rect: { x: 320, y: 330, w: 120, h: 30 }, onClick: () => state.chooseModel('K3'), text: 'K3' }));
    if (state.menu === 'effort') {
      ['Standard', 'High'].forEach((label, i) => rows.push(el('button', {
        matches: [sel('mode-effort-option')],
        rect: { x: 320, y: 370 + i * 40, w: 120, h: 30 },
        onClick: () => state.chooseEffort(label),
        text: label
      })));
    }
  }
  return rows;
}

function renderSearch(state, search) {
  return el('div', {
    matches: [sel('tool-flow')],
    children: [
      el('button', { matches: [sel('tool-flow-toggle')], attrs: { 'aria-expanded': String(!!state.flowOpen) }, rect: { x: 300, y: 60, w: 300, h: 30 }, onClick: () => { state.flowOpen = true; }, text: 'Searched the web' }),
      el('div', { matches: [sel('tool-step'), sel('tool-step-thinking')], text: 'Private reasoning' }),
      el('div', {
        matches: [sel('tool-step')],
        attrs: { class: 'toolcall-container toolcall-web_search' },
        children: [
          el('div', {
            matches: [sel('tool-step-trigger')],
            attrs: { 'aria-controls': 'detail-0', 'aria-expanded': String(!!state.stepOpen) },
            rect: { x: 300, y: 100, w: 200, h: 30 },
            onClick: () => { state.stepOpen = true; },
            children: [el('span', { matches: [sel('tool-step-title')], text: `Found ${search.length} web pages` })]
          }),
          el('div', {
            attrs: { id: 'detail-0' },
            children: state.stepOpen ? search.map((hit) => el('a', {
              matches: [sel('tool-step-link')],
              attrs: { href: hit.url },
              children: [el('span', { matches: [sel('tool-step-link-title')], text: hit.title }), el('span', { matches: [sel('tool-step-link-site')], text: hit.site })]
            })) : []
          })
        ]
      })
    ]
  });
}

const takePrompt = (state) => {
  state.turns.push(user(state.composerText, state.chips.splice(0)));
  state.composerText = '';
  state.stop = true;
};

// `steps` run one per reading of the turns after Send; the last one repeats.
function makeKimi({ url = 'https://www.kimi.ai/', history = [], reply = 'Answer', replyTurn = {}, steps = null, onSend = takePrompt, onNavigate = null, ...overrides } = {}) {
  const state = {
    model: 'Instant',
    effort: 'Standard',
    effortHidden: false,
    hasEffortMenu: true,
    menu: null,
    disabled: [],
    locked: [],
    composerText: '',
    selectAll: false,
    turns: [],
    chips: [],
    foreignCards: [],
    foreignDeleted: 0,
    stop: false,
    stopClicks: 0,
    sent: 0,
    reads: 0,
    optionClicks: [],
    onSend,
    // A model the account cannot use stays unselected when clicked.
    chooseModel(label) {
      state.optionClicks.push(label);
      if (!state.locked.includes(label) && !state.disabled.includes(label)) state.model = label;
      state.menu = null;
    },
    chooseEffort(label) {
      state.optionClicks.push(label);
      state.effort = label;
      state.menu = null;
    },
    ...overrides
  };
  const script = steps || [
    () => {},
    () => { state.turns.push(answer(reply, replyTurn)); state.stop = false; },
    () => {}
  ];
  const page = createFakePage({
    state,
    render: renderKimi,
    url,
    onNavigate: (next, fake) => {
      state.turns = next.includes('/chat/') ? [...history] : [];
      onNavigate?.(next, fake);
    },
    onEvaluate: (js) => {
      if (!js.includes('function readKimiTurns(') || !state.sent) return;
      script[Math.min(state.reads, script.length - 1)](state, page);
      state.reads += 1;
    }
  });
  const core = new ProviderCore({ page, adapter: kimiAdapter, timings: FAST_TIMINGS });
  const ask = (options = {}) => core.query({ prompt: 'ping', timeoutMs: 300, ...options });
  return { state, page, core, ask };
}

const nothingSent = (state) => {
  assert.equal(state.composerText, '');
  assert.equal(state.sent, 0);
};
const turnsOf = (...turns) => turns.map(({ role, text }) => ({ role, text }));
const baselineOf = (...turns) => ({ turns: turns.map(({ role, text }) => ({ role, textHash: hashTurnText(text) })) });
const progression = (before, after, expectedUserText = 'ping') => evaluateKimiTurnProgression({
  baseline: baselineOf(...before), currentTurns: turnsOf(...after), expectedUserText
});

test('the adapter meets the provider contract and declares no capability Kimi lacks', () => {
  assert.equal(validateProviderAdapter(kimiAdapter), kimiAdapter);
  assert.equal(kimiAdapter.id, 'kimi');
  assert.equal(kimiAdapter.name, 'Kimi');
  assert.equal(kimiAdapter.defaultUrl, 'https://www.kimi.ai/');
  assert.deepEqual(kimiAdapter.timings, { sendEnableMs: 60_000 });
  assert.deepEqual(kimiAdapter.capabilities, {});
  assert.equal(validateProviderAdapter(createKimiAdapter()).id, 'kimi');
});

test('the profile keeps every selector that was checked on the live page', () => {
  const selectors = profile.anchors.flatMap((anchor) => anchor.branches.map((branch) => branch.selector));
  for (const selector of [
    'div.chat-input-editor[contenteditable="true"]', '.next-sidebar-history-list__login', 'div.send-button-container',
    'div.send-button-container.disabled', 'div.send-button-container.stop', 'input.hidden-input[type="file"]',
    'div.chat-editor-attachment-area', 'div.file-card-container', 'div.file-card-container.parsing', 'div.file-card-delete', 'div.segment.segment-user',
    'div.segment.segment-assistant', 'div.markdown', '.toolcall-flow', 'button.toolcall-flow__summary', '.toolcall-trigger',
    '[data-testid="model-select-trigger"]', 'span.name', 'span.current-effort', '[data-testid="model-option"]',
    '[data-testid="model-more-trigger"]', '[data-testid="model-more-option"]', '[data-testid="model-effort-item"]',
    '[data-testid="model-effort-option"]', '.segment-assistant-actions', '.modal-container', 'div.ref', '.ref-action',
    'a.site-item', '.toolcall-container', 'a.search-tool-detail-item'
  ]) assert.ok(selectors.includes(selector), selector);
});

test('discovery lists primary models, More models and efforts, clicks no option, and closes the menu it opened', async () => {
  const { state, core } = makeKimi({ model: 'K3.1 Pro', effort: 'High' });
  const options = await core.listProviderOptions();
  assert.deepEqual(options.models.map(({ label, group, selected }) => [label, group, selected]), [
    ['K3.1 Pro', 'primary', true], ['K2.8 Preview', 'primary', false], ['Instant', 'primary', false], ['K3', 'more', false]
  ]);
  assert.equal(options.models[0].optionId, 'k3d1-agent');
  assert.equal(options.models[0].sublabel, 'for hard problems');
  assert.deepEqual(options.efforts.map(({ label, modelLabel, selected }) => [label, modelLabel, selected]), [['Standard', 'K3.1 Pro', false], ['High', 'K3.1 Pro', true]]);
  // Only the selected model's efforts were on show.
  assert.deepEqual(options.models[0].compatibleEfforts.map((effort) => effort.label), ['Standard', 'High']);
  assert.equal(options.models[1].compatibleEfforts, 'unknown');
  assert.deepEqual(options.surfaces, [{ id: 'chat', label: 'Chat', active: true, supported: true }]);
  assert.deepEqual(options.tools, []);
  assert.deepEqual(options.current, { model: 'K3.1 Pro', effort: 'High', sliderIndex: null, surface: 'chat', fast: null, rawLabel: 'K3.1 Pro | High', slug: null });
  assert.deepEqual([state.model, state.effort, state.menu, state.optionClicks.length], ['K3.1 Pro', 'High', null, 0]);
  nothingSent(state);
});

test('discovery leaves a menu that was already open as it found it', async () => {
  for (const menu of ['main', 'more', 'effort']) {
    const { state, core } = makeKimi({ menu });
    assert.equal((await core.listProviderOptions()).models.length, 4);
    assert.equal(state.menu, menu);
    assert.equal(state.optionClicks.length, 0);
  }
});

test('discovery on a model with no effort menu lists no efforts', async () => {
  const { state, core } = makeKimi({ hasEffortMenu: false });
  const options = await core.listProviderOptions();
  assert.deepEqual(options.efforts, []);
  assert.equal(options.models.length, 4);
  assert.equal(state.menu, null);
});

test('K3 with Standard effort is chosen on two separate axes, and both are verified after the answer', async () => {
  const { state, ask } = makeKimi({ model: 'Instant', effort: 'High' });
  const { text, meta } = await ask({ modelIntent: 'K3', effort: 'Standard' });
  assert.equal(text, 'Answer');
  assert.deepEqual([state.model, state.effort], ['K3', 'Standard']);
  assert.deepEqual(meta.pickerVerification.model, { requested: 'K3', confirmedBeforeSend: 'K3', afterAnswer: 'K3', status: 'composer_confirmed', source: 'composer_after_answer' });
  assert.deepEqual(meta.pickerVerification.effort, { requested: 'Standard', confirmedBeforeSend: 'Standard', afterAnswer: 'Standard', status: 'composer_confirmed', source: 'composer_after_answer' });
  assert.equal(meta.degradedFrom, undefined);
});

test('a model is matched by label, by spelling variant and by menu key', async () => {
  for (const modelIntent of ['K3.1 Pro', 'k3.1-pro', 'k3d1-agent']) {
    const { state, ask } = makeKimi();
    const { meta } = await ask({ modelIntent });
    assert.equal(state.model, 'K3.1 Pro', modelIntent);
    assert.equal(meta.confirmedPicker.model, 'K3.1 Pro');
  }
});

test('a selection the page already shows needs no menu', async () => {
  const { page, state, ask } = makeKimi({ model: 'K3.1 Pro', effort: 'High' });
  await ask({ modeIntent: 'k3.1-pro' });
  assert.equal(state.optionClicks.length, 0);
  assert.deepEqual(page.clicks.filter(([, y]) => y < 590), []);
});

test('each legacy name sets its model, the thinking ones also High, and a caller can set another effort beside it', async () => {
  const aliases = Object.fromEntries(Object.keys(KIMI_MODE_INTENTS).map((modeIntent) => [
    modeIntent, kimiAdapter.picker.resolveLegacyAliases(parsePickerRequest({ modeIntent }))
  ]));
  assert.deepEqual(aliases, {
    instant: { model: 'Instant', effort: null },
    'k2.8-preview': { model: 'K2.8 Preview', effort: 'High' },
    k3: { model: 'K3', effort: 'High' },
    'k3.1-pro': { model: 'K3.1 Pro', effort: 'High' }
  });
  const legacy = makeKimi();
  await legacy.ask({ modeIntent: 'k3.1-pro' });
  assert.deepEqual([legacy.state.model, legacy.state.effort], ['K3.1 Pro', 'High']);

  const overridden = makeKimi({ effort: 'High' });
  const { meta } = await overridden.ask({ modeIntent: 'k3', effort: 'Standard' });
  assert.deepEqual([overridden.state.model, overridden.state.effort], ['K3', 'Standard']);
  assert.equal(meta.pickerVerification.effort.requested, 'Standard');
});

test('a legacy name beside a different model, or a name Kimi does not have, is refused before any page work', async () => {
  const { state, page, ask } = makeKimi();
  await assert.rejects(ask({ modeIntent: 'k3', modelIntent: 'Instant' }), { code: 'picker_intent_conflict' });
  await assert.rejects(ask({ modeIntent: 'extended-pro' }), (error) => (
    error.code === 'mode_intent_unsupported' && error.data.supported.includes('k3.1-pro')
  ));
  assert.equal(page.navigations.length, 0);
  nothingSent(state);
});

test('effort or model that changes while Kimi answers is a mismatch on that axis only', async () => {
  const drifting = (change) => makeKimi({
    steps: [() => {}, (state) => { Object.assign(state, change); state.turns.push(answer('Answer')); state.stop = false; }, () => {}]
  });
  const effort = (await drifting({ effort: 'Standard' }).ask({ modeIntent: 'k3.1-pro' })).meta;
  assert.equal(effort.pickerVerification.effort.status, 'mismatch');
  assert.equal(effort.pickerVerification.model.status, 'composer_confirmed');
  assert.deepEqual(effort.degradedFrom, { effort: { requested: 'High', confirmedBeforeSend: 'High', afterAnswer: 'Standard', source: 'composer_after_answer' } });

  const model = (await drifting({ model: 'Instant' }).ask({ modeIntent: 'k3.1-pro' })).meta;
  assert.equal(model.pickerVerification.model.status, 'mismatch');
  assert.equal(model.pickerVerification.effort.status, 'composer_confirmed');
  assert.deepEqual(Object.keys(model.degradedFrom), ['model']);
});

test('a hidden effort label is not read as the effort', async () => {
  const { meta } = await makeKimi({ effort: 'High', effortHidden: true }).ask({ modelIntent: 'Instant' });
  assert.equal(meta.confirmedPicker.effort, null);
  assert.equal(meta.pickerVerification.effort.status, 'unverified');
  assert.equal(meta.pickerVerification.effort.afterAnswer, null);
});

test('an option that is missing, disabled, or does not take is refused with the live options, and nothing is typed', async () => {
  const cases = [
    [{}, { modelIntent: 'K9' }, 'model_intent_unsupported', 'option_not_found'],
    [{ disabled: ['K3.1 Pro'] }, { modelIntent: 'K3.1 Pro' }, 'model_intent_unsupported', 'option_disabled'],
    [{ locked: ['K3.1 Pro'] }, { modelIntent: 'K3.1 Pro' }, 'model_intent_unsupported', 'option_not_selected'],
    [{}, { effort: 'Extreme' }, 'effort_intent_unsupported', 'option_not_found'],
    [{}, { effort: 0 }, 'effort_intent_unsupported', 'option_not_found'],
    [{ hasEffortMenu: false }, { effort: 'High' }, 'effort_intent_unsupported', 'option_not_found']
  ];
  for (const [page, request, code, reason] of cases) {
    const { state, ask } = makeKimi(page);
    await assert.rejects(ask(request), (error) => {
      assert.equal(error.code, code);
      assert.equal(error.data.reason, reason);
      assert.deepEqual(error.data.availableOptions.models.map((model) => model.label), ['K3.1 Pro', 'K2.8 Preview', 'Instant', 'K3']);
      assert.equal(error.submissionStage, 'not_submitted');
      return true;
    });
    assert.equal(state.menu, null);
    nothingSent(state);
  }
});

test('an effort choice that moves the model fails the final re-read of both axes', async () => {
  const { state, ask } = makeKimi();
  state.chooseEffort = (label) => { state.effort = label; state.model = 'Instant'; state.menu = null; };
  await assert.rejects(ask({ modelIntent: 'K3', effort: 'High' }), (error) => (
    error.code === 'picker_confirmation_failed' && error.data.axis === 'model' && error.data.availableOptions !== null
  ));
  nothingSent(state);
});

test('a picker that changes while the prompt is typed, or as Send is read, stops the send', async () => {
  const typed = makeKimi();
  const insertText = typed.page.insertText;
  typed.page.insertText = async (text) => { typed.state.effort = 'Standard'; await insertText(text); };
  await assert.rejects(typed.ask({ modeIntent: 'k3' }), (error) => (
    error.code === 'picker_confirmation_failed' && error.submissionStage === 'not_submitted'
  ));
  assert.equal(typed.state.sent, 0);

  const waiting = makeKimi();
  const evaluate = waiting.page.evaluate;
  waiting.page.evaluate = async (js) => {
    if (js.includes('function readSendButton(')) waiting.state.model = 'Instant';
    return await evaluate(js);
  };
  // Because awaitSendReady runs before the dispatch gate, a drift while waiting
  // for Send stays not_submitted so retries remain safe.
  await assert.rejects(waiting.ask({ modeIntent: 'k3' }), (error) => (
    error.code === 'picker_confirmation_failed' && error.submissionStage === 'not_submitted'
  ));
  assert.equal(waiting.state.sent, 0);
});

test('the Work surface, a Fast setting, research and images are rejected before the prompt or any file is touched', async () => {
  const context = (page) => {
    const core = new ProviderCore({ page, adapter: kimiAdapter });
    const ctx = {
      page,
      timings: FAST_TIMINGS,
      evalScript: (fn, args) => core.evalScript(fn, args),
      clickRect: (rect) => core.clickRect(rect),
      throwIfStopRequested: () => {},
      sleep: async () => {}
    };
    ctx.waitFor = (read, accept, options) => waitFor(ctx, read, accept, options);
    return ctx;
  };
  const cases = [
    [{ surface: 'work' }, {}, 'surface_incompatible_with_model'],
    [{ fast: true }, {}, 'fast_toggle_unsupported'],
    [{ modelIntent: 'K3' }, { research: true }, 'research_requires_chatgpt'],
    [{ modelIntent: 'K3' }, { imageGeneration: true }, 'image_generation_unsupported']
  ];
  for (const [request, flags, code] of cases) {
    const { state, page } = makeKimi();
    await assert.rejects(
      kimiAdapter.picker.applySelection(context(page), parsePickerRequest(request), flags),
      (error) => error.code === code && error.data.availableOptions.efforts.length === 2
    );
    assert.deepEqual([state.model, state.optionClicks.length, page.keys.filter((key) => key !== 'Escape').length], ['Instant', 0, 0]);
  }

  const draft = makeKimi({ chips: ['old-draft PDF 1 KB'] });
  await assert.rejects(draft.ask({ surface: 'work' }), { code: 'surface_incompatible_with_model' });
  assert.deepEqual(draft.state.chips, ['old-draft PDF 1 KB']);
  await assert.rejects(draft.ask({ fast: true }), { code: 'fast_toggle_unsupported' });
  await assert.rejects(draft.ask({ imageGeneration: true, imageOutDir: '/unused' }), { code: 'image_generation_unsupported' });
  await assert.rejects(draft.ask({ research: true }), { code: 'research_requires_chatgpt' });
  nothingSent(draft.state);

  // Kimi has no Fast toggle, so fast: false succeeds as a no-op with honest no_fast_control provenance.
  const fastFalse = makeKimi();
  const fastFalseResult = await fastFalse.ask({ surface: 'chat', fast: false });
  assert.equal(fastFalseResult.meta.pickerVerification.surface.status, 'composer_confirmed');
  assert.deepEqual(fastFalseResult.meta.pickerVerification.fast, {
    requested: false,
    actual: false,
    confirmedBeforeSend: false,
    afterAnswer: false,
    status: 'unverified',
    source: 'no_fast_control'
  });
});

test('a kimi.com conversation continues on kimi.com under the kimi-com scope', async () => {
  const history = [user('first question'), answer('first answer')];
  const { state, page, ask } = makeKimi({ history });
  const { text, meta } = await ask({ chatUrl: CHAT_COM, expectedProfileScopeId: 'profile-main:kimi-com' });
  assert.deepEqual(page.navigations, [CHAT_COM]);
  assert.equal(text, 'Answer');
  assert.deepEqual(meta.scopedIdentity, { provider: 'kimi', profileScopeId: 'profile-main:kimi-com', providerConversationId: 'd5119f544a4282b90a070001' });
  assert.equal(meta.conversationUrl, CHAT_COM);
  assert.deepEqual(state.turns.map((turn) => turn.text), ['first question', 'first answer', 'ping', 'Answer']);
});

test('a conversation from the other Kimi site, or a page that lands elsewhere, is refused', async () => {
  const scoped = makeKimi();
  await assert.rejects(scoped.ask({ chatUrl: CHAT_AI, expectedProfileScopeId: 'profile-main:kimi-com' }), { code: 'conversation_scope_mismatch' });
  assert.equal(scoped.page.navigations.length, 0);

  for (const landed of [CHAT_AI, 'https://www.kimi.com/', 'https://www.kimi.com/chat/another0000000000001']) {
    const moved = makeKimi({ history: [user('q'), answer('a')], onNavigate: (next, page) => { page.url = landed; } });
    await assert.rejects(moved.ask({ chatUrl: CHAT_COM }), { code: 'conversation_scope_mismatch' });
    nothingSent(moved.state);
  }
});

test('a page that leaves the conversation while the prompt is typed is not sent to', async () => {
  const { state, page, ask } = makeKimi({ history: [user('q'), answer('a')] });
  const insertText = page.insertText;
  page.insertText = async (text) => { page.url = 'https://www.kimi.com/chat/another0000000000001'; await insertText(text); };
  await assert.rejects(ask({ chatUrl: CHAT_COM }), { code: 'conversation_scope_mismatch' });
  assert.equal(state.sent, 0);
});

test('a fresh Kimi chat rejects the other origin before typing', async () => {
  const { ask, state } = makeKimi({ url: 'https://www.kimi.com/' });
  await assert.rejects(ask({ expectedProfileScopeId: 'profile-work:kimi-ai' }), { code: 'conversation_scope_mismatch' });
  nothingSent(state);
});

test('a fresh chat stays on the Kimi site the tab is on and must show no earlier turns', async () => {
  const com = makeKimi({ url: CHAT_COM });
  await com.ask();
  assert.deepEqual(com.page.navigations, ['https://www.kimi.com/']);

  const stale = makeKimi({ onNavigate: (_next, page) => { page.state.turns = [user('old'), answer('old')]; } });
  await assert.rejects(stale.ask(), { code: 'fresh_chat_unavailable' });
  await assert.rejects(stale.ask({ projectUrl: 'https://www.kimi.ai/project/x' }), { code: 'invalid_provider_url' });
  nothingSent(stale.state);
});

test('identical consecutive prompts: the second "ping" is proved by its place after the first', async () => {
  const history = [user('ping'), answer('first')];
  assert.equal(progression(history, history).reason, 'prompt_not_shown');
  assert.equal(progression(history, [...history, user('ping')]).reason, 'answer_not_shown');
  const proved = progression(history, [...history, user('ping'), answer('second')]);
  assert.deepEqual([proved.verified, proved.userIndex, proved.assistantIndex], [true, 2, 3]);

  const { text, meta } = await makeKimi({ history, reply: 'second' }).ask({ chatUrl: CHAT_AI });
  assert.equal(text, 'second');
  assert.equal(meta.answerProof.status, 'verified');
  assert.equal(meta.answerProof.overlapTurns, 2);
});

test('identical consecutive "OK" answers: the old "OK" is never taken for the new one', async () => {
  const history = [user('ping'), answer('OK')];
  // The new prompt shows, the old answer is still the last one on the page.
  const { state, ask } = makeKimi({
    history,
    steps: [() => { state.stop = false; }, () => {}, () => {}]
  });
  await assert.rejects(ask({ chatUrl: CHAT_AI }), (error) => (
    error.code === 'timeout_waiting_for_response' && error.data.lastState.progression.reason === 'answer_not_shown'
  ));

  const { text, meta } = await makeKimi({ history, reply: 'OK' }).ask({ chatUrl: CHAT_AI });
  assert.equal(text, 'OK');
  assert.equal(meta.completionEvidence.source, 'assistant-node');
  assert.equal(meta.answerProof.answerTextHash, hashTurnText('OK'));
});

test('turns dropped from the top keep their alignment only while what is left can be placed once', () => {
  const history = [user('one'), answer('1'), user('two'), answer('2')];
  const dropped = progression(history, [...history.slice(2), user('ping'), answer('OK')]);
  assert.deepEqual([dropped.verified, dropped.droppedTurns, dropped.assistantIndex], [true, 2, 3]);

  // A window of old turns that reads like old turns and a new exchange.
  const repeating = [user('ping'), answer('OK'), user('ping'), answer('OK'), user('other'), answer('OK')];
  assert.equal(progression(repeating, repeating.slice(1, 4)).reason, 'earlier_turns_ambiguous');
  assert.equal(progression(repeating, repeating.slice(1, 5)).verified, false);
  assert.equal(progression(history, [user('ping'), answer('OK')]).reason, 'earlier_turns_changed');
});

test('turns remounted in another order withhold the answer', async () => {
  const history = [user('one'), answer('1'), user('two'), answer('2')];
  const reordered = [history[2], history[3], history[0], history[1]];
  assert.equal(progression(history, [...reordered, user('ping'), answer('OK')]).reason, 'next_turn_is_not_the_prompt');
  // The old exchange, mounted again below a later one, reads like a new one.
  const asked = [user('ping'), answer('OK'), user('two'), answer('2')];
  assert.equal(progression(asked, [asked[2], asked[3], asked[0], asked[1]]).reason, 'prompt_equals_a_dropped_turn');

  const { ask } = makeKimi({
    history,
    steps: [() => {}, (state) => { state.turns = [...reordered, user('ping'), answer('OK')]; state.stop = false; }, () => {}]
  });
  await assert.rejects(ask({ chatUrl: CHAT_AI }), (error) => (
    error.code === 'timeout_waiting_for_response' && error.data.lastState.progression.verified === false
  ));
});

test('an earlier answer replaced in place, with no new prompt shown, withholds the answer', async () => {
  const history = [user('ping'), answer('OK')];
  assert.equal(progression(history, [user('ping'), answer('replaced')]).reason, 'earlier_turns_changed');
  // Replacing the last answer of a repeating chat leaves its first half intact.
  const repeating = [...history, ...history];
  assert.equal(progression(repeating, [...history, user('ping'), answer('replaced')]).verified, false);

  const { ask } = makeKimi({
    history,
    onSend: (state) => { state.composerText = ''; state.stop = true; },
    steps: [() => {}, (state) => { state.turns = [user('ping'), answer('replaced')]; state.stop = false; }, () => {}]
  });
  await assert.rejects(ask({ chatUrl: CHAT_AI }), { code: 'timeout_waiting_for_response' });
});

test('no state built only from earlier turns is ever proved, in any short conversation', () => {
  const exchanges = ['ping', 'two'].flatMap((prompt) => ['OK', '2'].map((reply) => [prompt, reply]));
  const conversations = (length) => (length === 0 ? [[]] : conversations(length - 1).flatMap((some) => exchanges.map((one) => [...some, one])));
  const orders = (items) => (items.length < 2 ? [items] : items.flatMap((item, i) => orders(items.toSpliced(i, 1)).map((rest) => [item, ...rest])));
  const flat = (some) => some.flatMap(([prompt, reply]) => [user(prompt), answer(reply)]);
  const windows = (turns) => turns.flatMap((_, start) => turns.slice(start).map((_, length) => turns.slice(start, start + length + 1)));
  let checked = 0;
  for (const conversation of [1, 2, 3].flatMap(conversations)) {
    const before = flat(conversation);
    const replaced = before.flatMap((turn, i) => (turn.role === 'assistant' ? ['OK', '2', 'new'].map((reply) => before.with(i, answer(reply))) : []));
    for (const state of [...orders(conversation).map(flat), ...replaced].flatMap(windows)) {
      checked += 1;
      const { verified } = progression(before, state);
      if (verified) assert.fail(`${before.map((turn) => turn.text)} => ${state.map((turn) => turn.text)}`);
    }
    // The same conversation with the new exchange added is always proved.
    for (const reply of ['OK', '2', 'new']) assert.equal(progression(before, [...before, user('ping'), answer(reply)]).verified, true);
  }
  assert.ok(checked > 10_000, `checked ${checked}`);
});

test('a refusal after Kimi took the prompt ends the run as refused', async () => {
  const { ask } = makeKimi({
    history: [user('ping'), answer('OK')],
    steps: [() => {}, (state) => { state.notice = REFUSAL; state.stop = false; }, () => {}]
  });
  await assert.rejects(ask({ chatUrl: CHAT_AI }), (error) => (
    error.code === 'send_refused' && error.data.stage === 'after_send' && error.data.notice === REFUSAL && error.submissionStage === 'submission_observed'
  ));

  const atSend = makeKimi({ onSend: (state) => { state.notice = 'You already have several chats open.'; } });
  await assert.rejects(atSend.ask(), (error) => error.code === 'send_refused' && error.data.stage === 'at_send');
});

test('another notice is recorded and does not end the run', async () => {
  const { ask } = makeKimi({ onSend: (state) => { takePrompt(state); state.notice = 'Try Kimi Plus for longer answers'; } });
  const { text, meta } = await ask();
  assert.equal(text, 'Answer');
  assert.deepEqual(meta.pageNotices, ['Try Kimi Plus for longer answers']);
});

test('a new prompt that is not the one sent, or is followed by another, is not proved', () => {
  const history = [user('one'), answer('1')];
  assert.equal(progression(history, [...history, user('something else'), answer('x')]).reason, 'next_turn_is_not_the_prompt');
  assert.equal(progression(history, [...history, answer('late')]).reason, 'next_turn_is_not_the_prompt');
  assert.equal(progression(history, [...history, user('ping'), answer('x'), user('ping'), answer('y')]).reason, 'another_prompt_followed');
  assert.equal(progression(history, [...history, user('ping'), answer('x'), user('later'), answer('y')]).reason, 'another_prompt_followed');
  assert.equal(progression([], [user('👍'), answer('x')], '👍').verified, true);
  assert.equal(progression([], [user('👎'), answer('x')], '👍').verified, false);
});

test('an answer qualifies only when idle, stopped, non-empty, settled and not refused', () => {
  const ready = {
    stopVisible: false,
    refusalNotice: null,
    progression: { verified: true, reason: null },
    answer: { chars: 2, idle: true, settled: true }
  };
  const qualify = (patch) => kimiAdapter.wait.qualifyCompletion({ ...ready, ...patch });
  assert.equal(qualify({}).qualified, true);
  assert.equal(qualify({}).evidence.source, 'assistant-node');
  assert.equal(qualify({ progression: { verified: false, reason: 'earlier_turns_changed' } }).reason, 'earlier_turns_changed');
  assert.equal(qualify({ refusalNotice: REFUSAL }).reason, 'refusal_notice_shown');
  assert.equal(qualify({ stopVisible: true }).reason, 'stop_control_shown');
  assert.equal(qualify({ answer: { ...ready.answer, idle: false } }).reason, 'answer_actions_not_shown');
  assert.equal(qualify({ answer: { ...ready.answer, chars: 0 } }).reason, 'answer_empty');
  assert.equal(qualify({ answer: { ...ready.answer, settled: false } }).reason, 'answer_still_changing');
  const unproved = kimiAdapter.wait.isNewAssistantTurn({ progression: { verified: false, reason: 'earlier_turns_ambiguous' } });
  assert.deepEqual([unproved.isNew, unproved.status, unproved.proof], [false, 'unverified', null]);
});

test('an answer that finishes as the deadline passes still gets its settling time', async (t) => {
  // The fixture advances one step per poll. Advance the clock at the same
  // rate so VM execution time cannot consume the hard deadline first.
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
  const poll = () => t.mock.timers.tick(FAST_TIMINGS.pollMs);
  let finished;
  const slow = makeKimi({
    steps: [...Array(40).fill(poll), (state) => {
      poll();
      state.turns.push(answer('late'));
      state.stop = false;
      finished = Date.now();
    }, poll]
  });
  assert.equal((await slow.ask({ timeoutMs: 1 })).text, 'late');
  assert.ok(Date.now() - finished >= FAST_TIMINGS.stableMs);
});

test('a still-generating answer cannot extend the hard deadline', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
  const slow = makeKimi({
    steps: [() => {}, () => t.mock.timers.tick(FAST_TIMINGS.hardResponseMs)]
  });
  await assert.rejects(slow.ask({ timeoutMs: 1 }), (error) =>
    error.code === 'timeout_waiting_for_response' &&
    error.data.timeoutMs === FAST_TIMINGS.hardResponseMs &&
    error.data.lastState.stopVisible === true
  );
});

test('earlier turns that mount only after the composer are waited for, so none of them passes as new', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
  const history = [user('ping'), answer('old')];
  const late = makeKimi({ history: [], reply: 'new' });
  let reads = 0;
  const evaluate = late.page.evaluate;
  late.page.evaluate = async (js) => {
    if (js.includes('function readKimiTurns(')) {
      t.mock.timers.tick(FAST_TIMINGS.pollMs);
      if (++reads === 4) late.state.turns = [...history];
    }
    return await evaluate(js);
  };
  const { text, meta } = await late.ask({ chatUrl: CHAT_AI });
  assert.equal(text, 'new');
  assert.equal(meta.answerProof.overlapTurns, 2);
});

test('earlier turns that never settle stop the send', async () => {
  const never = makeKimi({ history: [] });
  await assert.rejects(never.ask({ chatUrl: CHAT_AI }), (error) => error.code === 'conversation_capture_timeout' && error.data.reason === 'earlier_turns_not_settled');
  nothingSent(never.state);
});

test('turns dropped from the top while the prompt is typed do not stop the send; changed ones do', async () => {
  const history = [user('one'), answer('1'), user('two'), answer('2')];
  const typing = (change) => {
    const kimi = makeKimi({ history });
    const insertText = kimi.page.insertText;
    kimi.page.insertText = async (text) => { kimi.state.turns = change(kimi.state.turns); await insertText(text); };
    return kimi;
  };
  const { text, meta } = await typing((turns) => turns.slice(2)).ask({ chatUrl: CHAT_AI });
  assert.equal(text, 'Answer');
  assert.deepEqual([meta.answerProof.overlapTurns, meta.answerProof.droppedTurns], [2, 2]);

  const changed = typing((turns) => turns.with(3, answer('edited')));
  await assert.rejects(changed.ask({ chatUrl: CHAT_AI }), { code: 'conversation_navigation_changed' });
  assert.equal(changed.state.sent, 0);
});

test('a conversation still answering is neither sent to nor stopped', async () => {
  const { state, ask } = makeKimi({ history: [user('q'), answer('part', { idle: false })], stop: true });
  await assert.rejects(ask({ chatUrl: CHAT_AI }), { code: 'already_generating' });
  assert.equal(state.stopClicks, 0);
  nothingSent(state);
});

test('Send turning into the stop control before the click is waited out, never clicked', async () => {
  const { state, page, ask } = makeKimi();
  const insertText = page.insertText;
  page.insertText = async (text) => { await insertText(text); state.stop = true; };
  await assert.rejects(ask(), (error) => error.code === 'send_not_triggered' && error.data.reason === 'send_disabled');
  assert.deepEqual([state.stopClicks, state.sent], [0, 0]);
});

test('a stop request clicks the stop control, and only when one shows', async () => {
  const running = makeKimi({ stop: true });
  assert.equal((await running.core.requestStop()).clicked, true);
  assert.equal(running.state.stopClicks, 1);
  const idle = makeKimi();
  assert.equal((await idle.core.requestStop()).clicked, false);
  assert.equal(idle.page.clicks.length, 0);
});

test('a refused draft\'s files are removed inside the composer\'s attachment area only', async () => {
  const { state, ask } = makeKimi({ chips: ['doc_01_passport PDF 152.7 KB', 'probe-notes DOCX 933 Bytes'], foreignCards: ['stored-file PDF 2 KB'] });
  const { meta } = await ask();
  assert.deepEqual(state.turns[0].files, []);
  assert.deepEqual([state.foreignDeleted, state.foreignCards], [0, ['stored-file PDF 2 KB']]);
  assert.deepEqual(meta.draftAttachmentsRemoved, ['doc_01_passport PDF 152.7 KB', 'probe-notes DOCX 933 Bytes']);
});

test('a run reply cannot remove an attachment from a different Kimi chat', async () => {
  const { state, page, ask } = makeKimi({ history: [user('first'), answer('reply')], chips: ['draft.txt'] });
  const move = page.moveMouse;
  page.moveMouse = async (x, y) => {
    await move(x, y);
    if (page.moves.length === 2) page.url = CHAT_COM;
  };
  await assert.rejects(ask({ chatUrl: CHAT_AI, expectedConversationUrl: CHAT_AI }), { code: 'conversation_scope_mismatch' });
  assert.equal(page.url, CHAT_COM);
  assert.deepEqual(state.chips, ['draft.txt']);
  assert.equal(state.sent, 0);
});

test('a run reply rejects a Kimi answer captured after switching to another chat and back', async () => {
  const { state, page, ask } = makeKimi({ history: [user('first'), answer('reply')] });
  let stable = true;
  let observe;
  page.beginNavigationGuard = async check => {
    observe = url => { if (!check(url)) stable = false; };
    return { isStable: () => stable, dispose: async () => {} };
  };
  const evaluate = page.evaluate;
  page.evaluate = async js => {
    if (!js.includes('function captureAnswer(')) return evaluate(js);
    const target = state.turns;
    page.url = CHAT_COM;
    observe(page.url);
    state.turns = [user('other'), answer('different')];
    try {
      return await evaluate(js);
    } finally {
      state.turns = target;
      page.url = CHAT_AI;
      observe(page.url);
    }
  };
  await assert.rejects(ask({ chatUrl: CHAT_AI, expectedConversationUrl: CHAT_AI }), { code: 'conversation_scope_mismatch' });
  assert.equal(stable, false);
  assert.equal(page.url, CHAT_AI);
  assert.equal(state.sent, 1);
});

test('a changed attachment cannot go out with a queued Kimi reply', async t => {
  const { createHash } = await import('node:crypto');
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'kimi-upload-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'item.md');
  const approved = 'approved bytes';
  await fs.writeFile(file, 'different bytes');
  const { state, ask } = makeKimi({ history: [user('first'), answer('previous')] });
  const args = {
    chatUrl: CHAT_AI, expectedConversationUrl: CHAT_AI,
    attachments: [file], expectedAttachmentHashes: [createHash('sha256').update(approved).digest('hex')]
  };
  await assert.rejects(ask(args), /attachment_changed/);
  nothingSent(state);
  assert.deepEqual(state.chips, []);
  await fs.writeFile(file, approved);
  await ask(args);
  assert.equal(state.sent, 1);
});

test('a draft file that cannot be removed, or that comes back while typing, stops the send', async () => {
  const stuck = makeKimi({ chips: ['old-draft PDF 1 KB'] });
  // A pointer that never rests on the chip leaves its delete control inert.
  stuck.page.moveMouse = async () => {};
  await assert.rejects(stuck.ask(), (error) => error.code === 'fresh_chat_unavailable' && error.data.reason === 'draft_attachments');
  nothingSent(stuck.state);

  const returning = makeKimi();
  const insertText = returning.page.insertText;
  returning.page.insertText = async (text) => { returning.state.chips = ['old-draft PDF 1 KB']; await insertText(text); };
  await assert.rejects(returning.ask(), (error) => error.code === 'attachment_not_shown' && error.data.unexpected.length === 1);
  assert.equal(returning.state.sent, 0);
});

test('attached files are sent, kept out of the prompt text, and found again in the sent turn', async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'kimi-adapter-'));
  const attachments = [];
  for (const name of ['probe-brief.pdf', 'probe-notes.docx']) {
    attachments.push(path.join(folder, name));
    await fs.writeFile(attachments.at(-1), `synthetic ${name}`);
  }
  const { meta } = await makeKimi().ask({ attachments });
  assert.deepEqual(meta.attachments.map((file) => file.name), ['probe-brief.pdf', 'probe-notes.docx']);
  assert.deepEqual(meta.attachmentDelivery, { checked: true, complete: true, missing: [], unexpected: [] });
  assert.equal(meta.promptDelivery.complete, true);
});

test('a doubled last character is trimmed before Send', async () => {
  const { state, ask } = makeKimi({ dropText: (text) => `${text}${text.at(-1)}` });
  const { meta } = await ask({ prompt: 'line one' });
  assert.equal(state.turns[0].text, 'line one');
  assert.equal(meta.typing.trimmedTrailingChars, 1);
});

test('the finished answer brings its references and tool steps, without reasoning text or signed links', async () => {
  const signed = 'https://files.example/report.pdf?X-Amz-Signature=abcdef0123456789';
  const { state, ask } = makeKimi({
    reply: `Paris, see ${signed}`,
    replyTurn: {
      thinking: 'Private reasoning',
      search: [{ url: 'https://www.britannica.com/place/Paris', title: 'Paris', site: 'www.britannica.com' }],
      references: [{ url: 'https://www.britannica.com/place/Paris', title: 'Paris | Britannica' }, { url: signed, title: 'Report' }]
    }
  });
  const { text, meta } = await ask();
  assert.equal(state.panelOpen, true);
  assert.match(text, /^Paris, see \[provider-file\]/);
  assert.match(text, /1\. \[Paris \| Britannica\]\(https:\/\/www\.britannica\.com\/place\/Paris\)/);
  assert.deepEqual(meta.sources[1], { index: 2, url: null, file: 'Report', title: 'Report', kinds: ['panel'] });
  assert.deepEqual(meta.toolUse.steps, [{
    tool: 'web_search', title: 'Found 1 web pages', kind: 'search', count: 1,
    pages: [{ url: 'https://www.britannica.com/place/Paris', title: 'Paris', site: 'www.britannica.com' }]
  }]);
  assert.doesNotMatch(JSON.stringify({ text, meta }), /Private reasoning|X-Amz-Signature/);
});

test('an answer to a prompt someone else sent during capture is not returned as this one', async () => {
  const { state, page, ask } = makeKimi();
  const evaluate = page.evaluate;
  page.evaluate = async (js) => {
    if (js.includes('function captureAnswer(')) state.turns.push(user('someone else'), answer('their answer'));
    return await evaluate(js);
  };
  await assert.rejects(ask(), (error) => error.code === 'answer_capture_failed' && error.data.reason === 'another_prompt_followed');
});

test('picker confirmation is re-read once after Send readiness instead of twice', async () => {
  const base = createKimiAdapter();
  let confirmationReads = 0;
  const wrapped = Object.freeze({
    ...base,
    picker: Object.freeze({
      ...base.picker,
      readConfirmationLabel: async (...args) => {
        confirmationReads += 1;
        return await base.picker.readConfirmationLabel(...args);
      }
    })
  });
  const { page } = makeKimi();
  const core = new ProviderCore({ page, adapter: wrapped, timings: FAST_TIMINGS });
  const { text } = await core.query({ prompt: 'ping', modeIntent: 'k3', timeoutMs: 300 });
  assert.equal(text, 'Answer');
  assert.equal(confirmationReads, 1);
});

test('large conversations evaluate turn progression in linear time and cache turn hashes safely', () => {
  const history = Array.from({ length: 500 }, (_, i) => (i % 2 === 0 ? user(`u-${i}`) : answer(`a-${i}`)));
  const dropped = progression(history, [...history.slice(200), user('fresh-prompt'), answer('fresh-answer')], 'fresh-prompt');
  assert.deepEqual([dropped.verified, dropped.droppedTurns, dropped.overlapTurns, dropped.assistantIndex], [true, 200, 300, 301]);

  const collided = progression(history, [...history.slice(200), user('u-0'), answer('stale')], 'u-0');
  assert.equal(collided.verified, false);
  assert.equal(collided.reason, 'prompt_equals_a_dropped_turn');

  const repeatedTail = [user('repeat-u'), answer('repeat-a')];
  const ambiguousHistory = [...history.slice(0, 100), ...repeatedTail, ...history.slice(100, 200), ...repeatedTail];
  const ambiguous = progression(ambiguousHistory, [...repeatedTail, user('fresh-prompt'), answer('fresh-answer')], 'fresh-prompt');
  assert.equal(ambiguous.verified, false);
  assert.equal(ambiguous.reason, 'earlier_turns_ambiguous');

  // Repeated and high-cardinality texts produce stable hashes across cache eviction.
  const firstHash = hashTurnText('cache-target-0');
  for (let i = 0; i < 600; i += 1) {
    assert.equal(hashTurnText(`cache-target-${i}`).length, 64);
  }
  assert.equal(hashTurnText('cache-target-0'), firstHash);
});

test('earlier turns disappearing completely before Send stops dispatch', async () => {
  const history = [user('first'), answer('one')];
  const { state: clearedState, page: clearedPage } = makeKimi({ history });
  const clearedCore = new ProviderCore({ page: clearedPage, adapter: kimiAdapter, timings: FAST_TIMINGS });
  const baseline = { turns: history.map((t) => ({ role: t.role, textHash: hashTurnText(t.text) })), userTurns: 1, expectedUserText: null };
  clearedPage.url = 'https://www.kimi.ai/';
  clearedState.composerText = 'ping';
  clearedState.turns = [];
  const clearedCtx = {
    page: clearedPage,
    timings: FAST_TIMINGS,
    profileNamespace: 'profile-main',
    submission: { scopedIdentity: null },
    evalScript: (fn, args) => clearedCore.evalScript(fn, args),
    throwIfStopRequested: () => {},
    sleep: async () => {}
  };
  clearedCtx.waitFor = (read, accept, options) => waitFor(clearedCtx, read, accept, options);
  await assert.rejects(
    kimiAdapter.composer.awaitSendReady(clearedCtx, { prompt: 'ping', baseline, attachmentReport: [] }),
    (error) => error.code === 'conversation_navigation_changed' && error.data.reason === 'earlier_turns_changed_before_send'
  );
  assert.equal(clearedState.sent, 0);
});

test('readBaseline still takes its confirming second read when the first turn read exceeds controlMs', async () => {
  const history = [user('earlier question'), answer('earlier reply')];
  const { page } = makeKimi({ url: CHAT_AI, turns: history });
  const controlMs = 20;
  const timings = { ...FAST_TIMINGS, controlMs, pollMs: 5 };
  const core = new ProviderCore({ page, adapter: kimiAdapter, timings });
  let turnReads = 0;
  const originalEvaluate = page.evaluate;
  page.evaluate = async (js) => {
    if (js.includes('function readKimiTurns(')) {
      turnReads += 1;
      if (turnReads === 1) await new Promise((resolve) => setTimeout(resolve, controlMs + 35));
    }
    return await originalEvaluate(js);
  };
  const ctx = {
    page,
    timings,
    evalScript: (fn, args) => core.evalScript(fn, args),
    throwIfStopRequested: () => {},
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  };
  ctx.waitFor = (read, accept, options) => waitFor(ctx, read, accept, options);

  const baseline = await kimiAdapter.wait.readBaseline(ctx);
  assert.equal(turnReads, 2);
  assert.equal(baseline.userTurns, 1);
  assert.equal(baseline.turns.length, 2);
  assert.equal(baseline.expectedUserText, null);
});

test('a Kimi live-continuation send succeeds under a non-default profileScopeId', async () => {
  const history = [user('earlier question'), answer('earlier reply')];
  const { state, page, ask } = makeKimi({ history });
  const { text, meta } = await ask({
    chatUrl: CHAT_AI,
    expectedProfileScopeId: 'profile-work:kimi-ai'
  });
  assert.deepEqual(page.navigations, [CHAT_AI]);
  assert.equal(text, 'Answer');
  assert.deepEqual(meta.scopedIdentity, {
    provider: 'kimi',
    profileScopeId: 'profile-work:kimi-ai',
    providerConversationId: 'd5119f544a4282b90a070001'
  });
  assert.equal(state.sent, 1);
});
