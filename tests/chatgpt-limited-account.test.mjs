import test from 'node:test';
import assert from 'node:assert/strict';

import { parsePickerRequest } from '../picker-contract.mjs';
import {
  applyChatGptTwoViewPicker,
  buildChatGptPickerVerification,
  discoverChatGptProviderOptions
} from '../providers/chatgpt/picker.mjs';
import { chatgptAdapter } from '../providers/chatgpt/adapter.mjs';
import { ProviderCore } from '../provider-core.mjs';
import { limitEnd } from '../providers/chatgpt/limit-end.mjs';
import { queryUsageForResult } from '../http/answer-mode.mjs';
import { createRunOutcomes } from '../http/run-outcomes.mjs';
import { createChatOnlyMenuPage, createLimitedAccountMenuPage, LIMITED_LEVELS } from './fixtures/chat-only-model-menu.mjs';

const apply = (page, request) => applyChatGptTwoViewPicker(page, { pickerIntent: parsePickerRequest(request) });
const refusal = async (page, request) => {
  try {
    await apply(page, request);
  } catch (error) {
    return error;
  }
  throw new Error('the request was not refused');
};

// Every closed level costs a second and more of real waiting to try.
const SHORT_LEVELS = { ...LIMITED_LEVELS, 'GPT-6.2 Sol': ['Instant', 'Medium'] };

const { outcomeFromError } = createRunOutcomes({ runRecordForId: () => null });

const conversationUrl = 'https://chatgpt.com/c/conversation';
const fallbackEvidence = {
  source: 'response_metadata',
  conversationId: 'conversation',
  providerMessageId: 'answer',
  modelSlug: 'gpt-instant-fallback',
  resolvedModelSlug: 'gpt-instant-fallback',
  requestedModelSlug: 'gpt-instant-fallback'
};
const usageFor = (modeIntent, evidence = fallbackEvidence) => queryUsageForResult({
  result: { meta: { providerMessageId: 'answer', responseModeEvidence: evidence, confirmedPicker: { model: 'GPT-6.2 Sol' } } },
  conversationUrl,
  modeIntent
});

test('the listed options name a limited account and hold no credits row', async () => {
  const page = createLimitedAccountMenuPage({ limitTexts: ['Usage is paused until Dec 27'] });
  const entry = { detectPageState: async () => ({ url: 'https://chatgpt.com/', readyState: 'complete', visibility: 'visible', composerVisible: true }) };
  const core = new ProviderCore({ page, adapter: { ...chatgptAdapter, entry }, vendorId: 'chatgpt' });
  const snapshot = await core.listProviderOptions();
  assert.deepEqual(snapshot.models.map((m) => [m.label, m.selected, m.disabled]), [
    ['GPT-6.2 Sol', true, false], ['GPT-6.3 Astra', false, true], ['GPT-6.1 Terra', false, true]
  ]);
  assert.equal(snapshot.accountLimited, true);
  assert.deepEqual(snapshot.accountLimitedUntil, ['Dec 27']);
  assert.equal(snapshot.current.effort, 'Instant');
  assert.equal(snapshot.efforts[0].impliedSurface, 'chat');
  assert.equal(page.state.creditsClicks, 0);
});

test('the date after "until" is read, and nothing else of the sentence', () => {
  for (const [text, date] of [
    ['Dec 27', 'Dec 27'],
    ['Dec 27, 2026, 3:00 PM', 'Dec 27, 2026, 3:00 PM'],
    ['3:00 PM', '3:00 PM'],
    ['tomorrow at 3 PM', 'tomorrow at 3 PM'],
    ['Friday. Add credits', 'Friday'],
    ['Fri., Dec 27', 'Fri., Dec 27'],
    ['Dec 27, 3:00\u202fPM PST. Ada may add credits.', 'Dec 27, 3:00 PM PST'],
    ['Friday, December 27th at 15:00 GMT+1, Ada', 'Friday, December 27th at 15:00 GMT+1'],
    ['3 p.m. on Jan. 2 for Ada', '3 p.m. on Jan. 2'],
    ['27 December 2026', '27 December 2026'],
    ['12/27/2026, 3:00 PM', '12/27/2026, 3:00 PM']
  ]) assert.deepEqual(limitEnd(text), { date }, text);
  for (const [text, shape] of [
    ['May', '<word>'],
    ['May Smith has 3 more', '<word> <word> <word> <number> <word>'],
    ['your limit resets on Dec 27, 3 PM', '<word> <word> <word> <word> Dec 27, 3 PM'],
    ['3 more messages, Ada', '<number> <word> <word> <word>'],
    ['Sunny is back in 24h', '<word> <word> <word> <word> <number>'],
    // Names whose first letters are a weekday's.
    ['Satō pays', '<word> <word>'],
    ['Sun-hee pays 3/5', '<word> <word> <number>'],
    ['sun_lee pays', '<word> <word>']
  ]) assert.deepEqual(limitEnd(text), { shape }, text);
});

test('the listed options give the dates at which the menu says the limit ends', async () => {
  const until = async (limitTexts, options = {}) => {
    const page = createLimitedAccountMenuPage({ limitTexts, ...options });
    const { snapshot } = await discoverChatGptProviderOptions(page);
    return { snapshot, page };
  };
  const { snapshot, page } = await until([
    'Usage limit reached', 'Astra usage is paused until Dec 27, 3:00 PM. Add credits to go on.', 'Terra usage is paused until Dec 27, 3:00 PM.',
    'Sol usage is open until Friday', 'A chat called until Monday',
    { hidden: true, props: { innerText: 'Usage is paused until Dec 1' } },
    { rect: { x: 690, y: 500, w: 0, h: 0 }, children: ['Luna usage is paused until Jan 2.'] }
  ]);
  assert.deepEqual(snapshot.accountLimitedUntil, ['Dec 27, 3:00 PM', 'Friday', 'Jan 2']);
  assert.deepEqual(page.clicks, (await until([])).page.clicks);

  for (const [texts, options] of [
    [[]], [['Usage is paused until May says so']], [['Usage is paused until Dec 27'], { creditsRow: false }],
    // The date at which a model goes, in the model's own row.
    [[], { levels: { ...LIMITED_LEVELS, 'GPT-5 Usage until Dec 23': ['Instant'] } }]
  ]) assert.equal(Object.hasOwn((await until(texts, options)).snapshot, 'accountLimitedUntil'), false);
});

test('a model whose row mentions credits is still a model', async () => {
  const levels = { ...LIMITED_LEVELS, 'GPT-7 Uses more credits': ['Instant', 'Medium'] };
  const { snapshot } = await discoverChatGptProviderOptions(createLimitedAccountMenuPage({ levels, creditsRow: false }));
  assert.equal(snapshot.models.at(-1).label, 'GPT-7 Uses more credits');
  assert.equal(Object.hasOwn(snapshot, 'accountLimited'), false);
});

test('Instant is accepted on a limited account while it is the open level', async () => {
  for (const mergedPicker of ['true', null]) {
    const page = createLimitedAccountMenuPage({ mergedPicker });
    const applied = await apply(page, { modeIntent: 'instant' });
    assert.deepEqual([applied.model, applied.effort, applied.surface], ['GPT-6.2 Sol', 'Instant', 'chat']);
    assert.equal(page.state.creditsClicks, 0);
  }
});

test('Instant is found from another open level of a menu that is not Chat-only', async () => {
  const page = createLimitedAccountMenuPage({ level: 'Medium', openLevels: ['Instant', 'Medium'] });
  assert.equal((await apply(page, { modeIntent: 'instant' })).surface, 'chat');
  assert.equal(page.levelName(), 'Instant');
});

test('a menu that is not Chat-only can leave Instant, and reach it, by mode, level or model', async () => {
  const open = { creditsRow: false, disabledModels: [], openLevels: null };
  for (const [options, request, level] of [
    [open, { modeIntent: 'thinking' }, 'Medium'],
    [open, { modelIntent: 'GPT-6.2 Sol', effort: 'medium', surface: 'work' }, 'Medium'],
    [{ ...open, level: 'Medium' }, { effort: 0 }, 'Instant'],
    // The model's own slider opens on Instant, which the Work model lacks.
    [{ ...open, model: 'GPT-6.1 Terra', level: 'Light' }, { modelIntent: 'GPT-6.2 Sol' }, 'Instant'],
    [{ openLevels: ['Instant', 'Medium'] }, { modeIntent: 'thinking' }, 'Medium']
  ]) {
    const page = createLimitedAccountMenuPage(options);
    assert.equal((await apply(page, request)).confirmed, true, JSON.stringify(request));
    assert.deepEqual([page.state.model, page.levelName()], ['GPT-6.2 Sol', level]);
  }
});

test('a credits row that appears under the pointer is not clicked', async () => {
  const back = createLimitedAccountMenuPage({ creditsRow: 'late' });
  assert.equal((await apply(back, { modeIntent: 'instant' })).effort, 'Instant');
  assert.deepEqual([back.state.creditsShown, back.state.creditsClicks], [true, 0]);

  const choose = createLimitedAccountMenuPage({ creditsRow: 'late', model: 'GPT-6.1 Terra', level: 'Light', disabledModels: [], openLevels: null });
  assert.equal((await apply(choose, { modelIntent: 'GPT-6.2 Sol' })).model, 'GPT-6.2 Sol');
  assert.deepEqual([choose.state.model, choose.state.creditsShown, choose.state.creditsClicks], ['GPT-6.2 Sol', true, 0]);
});

test('a click in the model list lands on the named row or nowhere', async () => {
  // The row that takes the place of an Older models row, which opens for no gesture.
  const older = createLimitedAccountMenuPage({ creditsRow: 'late', olderRow: true });
  await discoverChatGptProviderOptions(older);
  assert.deepEqual([older.state.creditsShown, older.state.creditsClicks], [true, 0]);

  // `GPT-6` is part of `GPT-6.2`, the name left when its own row goes away.
  const gone = createChatOnlyMenuPage();
  const { moveMouse } = gone;
  gone.moveMouse = async (x, y) => {
    await moveMouse(x, y);
    if (gone.state.open && gone.state.view === 'advanced' && y === 278) gone.state.hiddenModel = 'GPT-6';
  };
  assert.equal((await refusal(gone, { modelIntent: 'GPT-6' })).code, 'picker_confirmation_failed');
  assert.deepEqual([gone.state.hiddenModel, gone.state.model], ['GPT-6', 'Latest']);

  // A list still sliding into place, one step per read.
  const sliding = createChatOnlyMenuPage({ slideIn: Array.from({ length: 25 }, (_, i) => 288 - i * 12) });
  assert.equal((await apply(sliding, { modelIntent: 'GPT-6.2' })).model, 'GPT-6.2');
  assert.equal(sliding.state.model, 'GPT-6.2');
});

test('a slider that cannot be read again is not reported as a closed level', async () => {
  const page = createLimitedAccountMenuPage();
  const { evaluate } = page;
  let reads = 0;
  page.evaluate = async (js) => {
    const state = await evaluate(js);
    const openedAgain = page.clicks.filter(([, y]) => y === 158).length === 2;
    if (openedAgain && state?.slider && (reads += 1) > 1) state.slider = null;
    return state;
  };
  assert.equal((await refusal(page, { modeIntent: 'instant' })).code, 'picker_confirmation_failed');
});

test('a limited account whose levels could not all be read says so', async () => {
  const page = createLimitedAccountMenuPage({ levels: SHORT_LEVELS, statusFor: (name, step, count) => (page.clicks.length > 4 ? '' : `${name}, ${step + 1} of ${count}.`) });
  const error = await refusal(page, { modeIntent: 'thinking' });
  assert.deepEqual([error.code, error.data.reason, error.data.supported], ['account_limited', 'level_name_unreadable', ['Instant']]);
  assert.match(outcomeFromError(error, { kind: 'query' }).detail, /The level "medium" could not be confirmed, because not every level could be read\. Levels found open: Instant\./);
});

test('a mode the limited menu does not offer is refused as a limited account, with the open levels', async () => {
  for (const [modeIntent, level, openLevels, requested, levels] of [
    ['extended-pro', 'Instant', ['Instant'], 'pro', LIMITED_LEVELS],
    ['thinking', 'Instant', ['Instant'], 'medium', SHORT_LEVELS],
    ['instant', 'Medium', ['Medium'], 'instant', SHORT_LEVELS]
  ]) {
    const page = createLimitedAccountMenuPage({ level, openLevels, levels });
    const error = await refusal(page, { modeIntent });
    assert.equal(error.code, 'account_limited', modeIntent);
    assert.equal(error.data.requested, requested);
    assert.deepEqual(error.data.supported, openLevels);
    assert.equal(page.levelName(), level);
    assert.equal(page.state.creditsClicks, 0);

    const outcome = outcomeFromError(error, { kind: 'query' });
    assert.equal(outcome.failure.code, 'account_limited');
    assert.equal(outcome.label, 'ChatGPT account limited');
    assert.match(outcome.detail, /ChatGPT is limiting this account/);
    assert.match(outcome.detail, /GPT-6\.3 Astra, GPT-6\.1 Terra turned off/);
    assert.ok(outcome.detail.includes(`Levels found open: ${openLevels.join(', ')}.`), outcome.detail);
  }
});

test('a dialog that a closed level opens is not pressed', async () => {
  for (const closedLevelDialog of [true, 'closes the menu']) {
    for (const request of [{ modeIntent: 'extended-pro' }, { effort: 2 }]) {
      const page = createLimitedAccountMenuPage({ closedLevelDialog });
      const error = await refusal(page, request);
      assert.deepEqual([error.code, error.data.reason, error.data.supported], ['account_limited', 'dialog_opened', ['Instant']]);
      assert.deepEqual([page.state.dialog, page.state.dialogClicks], [true, 0]);
    }
  }
});

test('a dialog over an account that is not limited does not make the level a missing one', async () => {
  const page = createChatOnlyMenuPage({ level: 'Medium', openLevels: ['Instant', 'Medium'], closedLevelDialog: true });
  const error = await refusal(page, { effort: 2 });
  assert.deepEqual([error.code, error.data.reason, page.state.dialogClicks], ['picker_confirmation_failed', 'dialog_opened', 0]);

  // Nor is the menu opened again, as it is after another refusal of an early menu.
  const closing = createChatOnlyMenuPage({ level: 'Medium', openLevels: ['Instant', 'Medium'], closedLevelDialog: 'closes on Escape' });
  assert.equal((await refusal(closing, { effort: 2 })).data.reason, 'dialog_opened');
  assert.equal(closing.clicks.filter(([, y]) => y === 158).length, 2);
});

test('a dialog elsewhere and a hint over the slider do not stop a selection', async () => {
  const page = createChatOnlyMenuPage({ level: 'Medium', tooltip: true });
  assert.equal((await apply(page, { modeIntent: 'extended-pro' })).effort, 'Pro');
});

test('what the menu of a page that did not know the limit yet refuses is asked of the limited menu', async () => {
  for (const [request, reason, supported] of [
    [{ modeIntent: 'extended-pro' }, 'level_not_on_slider', ['Instant']],
    [{ effort: 1 }, undefined, ['Instant']],
    [{ modelIntent: 'GPT-6.3 Astra' }, 'option_disabled', ['GPT-6.2 Sol']]
  ]) {
    const page = createChatOnlyMenuPage({
      model: 'Default', level: 'High', mergedPicker: 'true', toggleInList: true,
      levels: { Default: ['Instant', 'Medium', 'High', 'Light', 'Medium', 'Pro'], ...SHORT_LEVELS }
    });
    // The page learns of the limit once the menu has been read and closed.
    const { evaluate, state } = page;
    let wasOpen = false;
    page.evaluate = async (js) => {
      if (wasOpen && !state.open && state.model === 'Default') {
        Object.assign(state, {
          model: 'GPT-6.2 Sol', step: 0, hiddenModel: 'Default', creditsShown: true,
          disabledModels: ['GPT-6.3 Astra', 'GPT-6.1 Terra'], openLevels: ['Instant']
        });
      }
      wasOpen = state.open;
      return await evaluate(js);
    };
    const error = await refusal(page, request);
    assert.deepEqual([error.code, error.data.reason, error.data.supported], ['account_limited', reason, supported], JSON.stringify(request));
    assert.deepEqual([page.levelName(), state.creditsClicks], ['Instant', 0]);
  }
});

test('a closed level of the six-level slider is refused as a limited account', async () => {
  const page = createLimitedAccountMenuPage({
    model: 'Default',
    levels: { Default: ['Instant', 'Medium', 'High', 'Light', 'Medium', 'Pro'], 'GPT-6.3 Astra': ['Light', 'Medium', 'Pro'] }
  });
  const error = await refusal(page, { modeIntent: 'extended-pro' });
  assert.equal(error.code, 'account_limited');
  assert.deepEqual([error.data.requested, error.data.supported], ['pro', ['Instant']]);
});

test('a model the limited menu turned off is refused with the models still open', async () => {
  const error = await refusal(createLimitedAccountMenuPage(), { modelIntent: 'GPT-6.3 Astra' });
  assert.equal(error.code, 'account_limited');
  assert.deepEqual([error.data.axis, error.data.supported], ['model', ['GPT-6.2 Sol']]);
  assert.match(outcomeFromError(error, { kind: 'query' }).detail, /The model "GPT-6\.3 Astra" could not be selected\. Models found open: GPT-6\.2 Sol\./);
});

test('credits on offer, or a model turned off, does not alone name a limited account', async () => {
  for (const options of [{ disabledModels: [] }, { creditsRow: false }]) {
    const page = createLimitedAccountMenuPage({ levels: SHORT_LEVELS, ...options });
    const { snapshot } = await discoverChatGptProviderOptions(page);
    assert.equal(Object.hasOwn(snapshot, 'accountLimited'), false);
    assert.equal((await refusal(page, { modeIntent: 'extended-pro' })).code, 'effort_intent_unsupported');
  }
  const open = await discoverChatGptProviderOptions(createChatOnlyMenuPage());
  assert.equal(Object.hasOwn(open.snapshot, 'accountLimited'), false);
});

test('the credits row cannot be asked for as a model', async () => {
  for (const modelIntent of ['Add credits', 'credits']) {
    const page = createLimitedAccountMenuPage();
    assert.equal((await refusal(page, { modelIntent })).code, 'model_intent_unsupported');
    assert.equal(page.state.creditsClicks, 0);
  }
});

test('the fallback model answers as Instant and is shown to a caller who asked for Instant', () => {
  const instant = usageFor('instant');
  assert.deepEqual([instant.modeUsed, instant.modeVerification], ['instant', 'observed']);
  assert.deepEqual(instant.degradedFrom, { model: { afterAnswer: 'gpt-instant-fallback', source: 'response_metadata' } });
  assert.equal(instant.modelUsed, 'gpt-instant-fallback');

  // A caller who asked for Pro got less than Pro, whatever the model.
  assert.deepEqual(usageFor('extended-pro').degradedFrom, { modeIntent: 'extended-pro' });
  // A caller who asked for no mode was owed none.
  assert.equal(usageFor(null).degradedFrom, null);

  const usual = usageFor('instant', { ...fallbackEvidence, modelSlug: 'gpt-6-2', resolvedModelSlug: 'gpt-6-2' });
  assert.deepEqual([usual.modeUsed, usual.degradedFrom, usual.modelUsed], ['instant', null, 'GPT-6.2 Sol']);
});

test('the fallback model is a mismatch for the model the menu confirmed', () => {
  const verify = (request, confirmedBeforeSend) => buildChatGptPickerVerification({
    requested: parsePickerRequest(request), confirmedBeforeSend, responseModeEvidence: fallbackEvidence
  });
  const confirmed = { model: 'GPT-6.2 Sol', effort: 'Instant', surface: 'chat' };
  const instant = verify({ modeIntent: 'instant' }, confirmed);
  assert.deepEqual([instant.model.status, instant.effort.status, instant.surface.status], ['mismatch', 'observed', 'observed']);
  assert.equal(verify({ modelIntent: 'Latest' }, { ...confirmed, model: 'Latest' }).model.status, 'mismatch');
  assert.equal(verify({ modeIntent: 'none' }, null).model.status, 'observed');
});
