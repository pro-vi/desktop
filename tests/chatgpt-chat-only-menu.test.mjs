import test from 'node:test';
import assert from 'node:assert/strict';

import { parsePickerRequest } from '../picker-contract.mjs';
import {
  applyChatGptTwoViewPicker,
  buildChatGptPickerVerification,
  buildModeIntentProvenance,
  discoverChatGptProviderOptions,
  powerLevelName
} from '../providers/chatgpt/picker.mjs';
import { CHAT_ONLY_LEVELS, createChatOnlyMenuPage } from './fixtures/chat-only-model-menu.mjs';

const apply = (page, request) => applyChatGptTwoViewPicker(page, { pickerIntent: parsePickerRequest(request) });

test('each mode selects the level the Chat-only menu names, on the home page and a project page', async () => {
  for (const url of ['https://chatgpt.com/', 'https://chatgpt.com/g/g-p-00000000000000000000000000000000/project']) {
    for (const [modeIntent, level, start] of [
      ['extended-pro', 'Pro', 'Medium'],
      // At Pro the closed button's effort attribute already reads "medium".
      ['thinking', 'Medium', 'Pro'],
      ['instant', 'Instant', 'Pro']
    ]) {
      const page = createChatOnlyMenuPage({ url, level: start });
      const applied = await apply(page, { modeIntent });
      assert.equal(page.levelName(), level);
      assert.equal(applied.effort, level);
      assert.equal(applied.model, 'Latest');
      assert.equal(applied.surface, 'chat');
      const provenance = buildModeIntentProvenance({ confirmation: applied, modeIntent });
      assert.equal(provenance.activeIntent, modeIntent);
      assert.equal(provenance.powerMax, 4);
    }
  }
});

test('discovery leaves the Chat-only menu on the slider and changes no selection', async () => {
  const page = createChatOnlyMenuPage({ level: 'High' });
  const { snapshot } = await discoverChatGptProviderOptions(page);
  assert.equal(page.state.view, 'simple');
  assert.equal(page.state.open, false);
  assert.deepEqual([page.state.model, page.levelName(), page.state.history], ['Latest', 'High', []]);
  assert.deepEqual(snapshot.efforts.map((e) => [e.label, e.named, e.impliedSurface]), [
    ['Level 1', false, 'chat'], ['Level 2', false, 'chat'], ['High', true, 'chat'], ['Level 4', false, 'chat'], ['Level 5', false, 'chat']
  ]);
  assert.equal(snapshot.current.surface, 'chat');
  assert.deepEqual(snapshot.surfaces.filter((s) => s.supported).map((s) => s.id), ['chat']);
});

test('discovery names the current level of the merged menu as the page does', async () => {
  const levels = { Default: ['Instant', 'Medium', 'High', 'Low', 'Medium', 'Pro'] };
  const { snapshot } = await discoverChatGptProviderOptions(createChatOnlyMenuPage({ mergedPicker: 'true', levels, model: 'Default', level: 'Low' }));
  assert.deepEqual([snapshot.current.effort, snapshot.current.sliderIndex], ['Low', 3]);
});

test('Pro is the level named Pro, not the top level', async () => {
  const levels = { Latest: ['Instant', 'Medium', 'Pro', 'Max'] };
  const page = createChatOnlyMenuPage({ levels });
  const applied = await apply(page, { modeIntent: 'extended-pro' });
  assert.equal(applied.sliderIndex, 2);
  assert.equal(page.levelName(), 'Pro');
});

test('a slider without the level refuses and returns to where it was', async () => {
  const page = createChatOnlyMenuPage({ levels: { Latest: ['Instant', 'Medium', 'High', 'Max'] } });
  await assert.rejects(apply(page, { modeIntent: 'extended-pro' }), (error) => {
    assert.equal(error.code, 'effort_intent_unsupported');
    assert.equal(error.data.reason, 'level_not_on_slider');
    assert.deepEqual(error.data.supported, ['Medium', 'Max', 'High', 'Instant']);
    return true;
  });
  assert.equal(page.levelName(), 'Medium');
});

test('a level the page does not name is never confirmed', async () => {
  for (const statusFor of [
    () => '',
    // A status that lags the thumb.
    (_name, _step, count) => `Pro, 2 of ${count + 1}.`
  ]) {
    await assert.rejects(
      apply(createChatOnlyMenuPage({ statusFor }), { modeIntent: 'extended-pro' }),
      (error) => error.code === 'picker_confirmation_failed' && error.data.reason === 'level_name_unreadable'
    );
  }
  assert.equal(powerLevelName({ min: 0, max: 4, value: 4, statusText: 'Pro, 5 of 5.' }), 'Pro');
  assert.equal(powerLevelName({ min: 0, max: 5, value: 5, statusText: 'Pro, 6 of 6. Consumes usage faster' }), 'Pro');
  assert.equal(powerLevelName({ min: 0, max: 4, value: 1, statusText: 'Pro, 5 of 5.' }), null);
});

test('a mode leaves a pinned model for Latest, and a named model is matched exactly', async () => {
  const pinned = createChatOnlyMenuPage({ model: 'GPT-6.2' });
  assert.equal((await apply(pinned, { modeIntent: 'extended-pro' })).effort, 'Pro');
  assert.equal(pinned.state.model, 'Latest');

  const named = createChatOnlyMenuPage();
  assert.equal((await apply(named, { modelIntent: 'GPT-6', effort: 'pro' })).model, 'GPT-6');
  assert.equal(named.state.model, 'GPT-6');

  const withoutPro = createChatOnlyMenuPage();
  await assert.rejects(
    apply(withoutPro, { modelIntent: 'GPT-6.2', modeIntent: 'extended-pro' }),
    (error) => error.code === 'effort_intent_unsupported' && error.data.model === 'GPT-6.2'
  );
  const beyond = createChatOnlyMenuPage();
  await assert.rejects(
    apply(beyond, { modelIntent: 'GPT-6.2', effort: CHAT_ONLY_LEVELS['GPT-6.2'].length }),
    (error) => error.code === 'effort_intent_unsupported' && error.data.reason === 'position_not_on_slider'
  );
});

test('a model click that does not land fails instead of setting the level on another model', async () => {
  const page = createChatOnlyMenuPage({ model: 'GPT-6.2', level: 'High', ignoreModelClicks: true });
  await assert.rejects(
    apply(page, { modeIntent: 'thinking' }),
    (error) => error.code === 'picker_confirmation_failed' && error.data.axis === 'model'
  );
  assert.deepEqual([page.state.model, page.levelName()], ['GPT-6.2', 'High']);
});

test('surface pins follow the Chat-only menu', async () => {
  const page = createChatOnlyMenuPage({ level: 'High' });
  assert.equal((await apply(page, { surface: 'chat' })).effort, 'High');
  assert.equal((await apply(page, { modeIntent: 'extended-pro', surface: 'chat' })).effort, 'Pro');
  await assert.rejects(
    apply(page, { modeIntent: 'extended-pro', surface: 'work' }),
    (error) => error.code === 'surface_incompatible_with_model'
  );
});

test('a Pro answer from the Chat-only menu verifies on every axis', async () => {
  const confirmedBeforeSend = await apply(createChatOnlyMenuPage(), { modeIntent: 'extended-pro' });
  const verified = buildChatGptPickerVerification({
    requested: parsePickerRequest({ modelIntent: 'Latest', modeIntent: 'extended-pro' }),
    confirmedBeforeSend,
    responseModeEvidence: { source: 'response_metadata', modelSlug: 'gpt-6-pro', thinkingEffort: null }
  });
  assert.deepEqual(
    [verified.model.status, verified.effort.status, verified.surface.status],
    ['observed', 'observed', 'observed']
  );
});
