import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CHATGPT_MODE_PICKER_PRIMITIVES_JS,
  CHATGPT_MODEL_PICKER_PRIMITIVES_JS,
  isHighConfidenceModelControlDescriptor,
  isHighConfidenceModeControlDescriptor,
  isModelGenerationPickerState,
  isModeOnlyModelPickerState,
  isProjectModelModeControlDescriptor,
  isProjectOptionsControlDescriptor,
  modeTriggerConfirmsActive,
  modeIntentForLabel,
  modeIntentLabelLooksUsable,
  modeOptionLooksSelected,
  modePowerLevelFromStatus,
  modePowerScaleLooksSupported,
  modePowerTargetIndex,
  modePowerTrack,
  parseModePowerInteger,
  modelIntentForLabel,
  modelIntentLabelLooksUsable,
  modelOptionLabelLooksSelected,
  scoreModeOptionCandidate,
  scoreModeTriggerCandidate,
  scoreModelConfigureCandidate,
  scoreModelLegacyModelsCandidate,
  scoreModelOptionCandidate,
  scoreModelTriggerCandidate,
  scoreModelVersionDropdownCandidate,
  shouldTrackPendingModeTrigger,
  shouldTrackPendingModelTrigger
} from '../chatgpt-ui-primitives.mjs';

test('chatgpt-ui-primitives: maps usable model labels and rejects attachment chrome', () => {
  assert.equal(modelIntentForLabel('GPT-5.5 Pro'), 'gpt-5.5-pro');
  assert.equal(modelIntentForLabel('GPT-5.4 Pro legacy'), 'gpt-5.4-pro');
  assert.equal(modelIntentForLabel('Legacy Pro'), 'gpt-5.4-pro');
  assert.equal(modelIntentForLabel('uploaded GPT-5.4 Pro attached file'), null);
  assert.equal(modelIntentLabelLooksUsable('uploaded GPT-5.4 Pro attached file', 'gpt-5.4-pro'), false);
  assert.equal(modelIntentForLabel('Try again • 5.5 Pro'), null);
  assert.equal(modelIntentLabelLooksUsable('Try again • 5.5 Pro', 'gpt-5.5-pro'), false);
  assert.equal(modelIntentForLabel('• 5.5 Pro'), 'gpt-5.5-pro');
  assert.equal(modelOptionLabelLooksSelected('• 5.5 Pro'), true);
});

test('chatgpt-ui-primitives: detects current mode-only model switcher menus', () => {
  assert.equal(
    isModeOnlyModelPickerState({
      menuText: 'Latest Instant For everyday chats Thinking For complex questions Pro Research-grade intelligence Configure...',
      optionHints: ['instant', 'thinking', 'pro']
    }),
    true
  );
  assert.equal(
    isModeOnlyModelPickerState({
      menuText: 'Latest Instant Thinking Pro GPT-5.4 Pro GPT-5.5 Pro',
      optionHints: ['gpt-5.4 pro']
    }),
    false
  );
});

test('chatgpt-ui-primitives: detects generation picker menus without the target legacy model', () => {
  assert.equal(
    isModelGenerationPickerState({
      menuText: 'Intelligence Model Latest Instant 5.3 For everyday chats Thinking 5.5 For complex questions Pro 5.5 Research-grade intelligence',
      optionHints: ['instant 5.3', 'thinking 5.5', 'pro 5.5']
    }),
    true
  );
  assert.equal(
    isModelGenerationPickerState({
      menuText: 'Latest Instant For everyday chats Thinking For complex questions Pro Research-grade intelligence Configure...',
      optionHints: ['instant', 'thinking', 'pro']
    }),
    false
  );
});

test('chatgpt-ui-primitives: identifies project model/mode control without matching profile options', () => {
  assert.equal(
    isProjectModelModeControlDescriptor({ label: 'Extended Pro', isButtonLike: true }),
    true
  );
  assert.equal(
    isProjectModelModeControlDescriptor({ label: 'Extended Pro', aria: 'Accounts profile menu', isButtonLike: true }),
    false
  );
  assert.equal(
    isProjectModelModeControlDescriptor({ label: 'Rename project Extended Pro', isButtonLike: true }),
    false
  );
  assert.equal(
    isProjectModelModeControlDescriptor({ label: 'Extended Pro, click to remove', isButtonLike: true }),
    false
  );
});

test('chatgpt-ui-primitives: classifies high-confidence model and project option controls', () => {
  assert.equal(
    isHighConfidenceModelControlDescriptor({
      label: 'ChatGPT',
      dataTestId: 'model-switcher-dropdown-button',
      isButtonLike: true
    }),
    true
  );
  assert.equal(
    isHighConfidenceModelControlDescriptor({ label: 'GPT-5.4 Pro', isButtonLike: true }),
    true
  );
  assert.equal(
    isProjectOptionsControlDescriptor({ label: 'Open project options', isButtonLike: true }),
    true
  );
});

test('chatgpt-ui-primitives: ranks explicit model controls and rejects pure mode chips', () => {
  const exactTarget = scoreModelTriggerCandidate({
    label: 'GPT-5.4 Pro',
    intent: 'gpt-5.4-pro',
    targetIntent: 'gpt-5.4-pro',
    highConfidence: true,
    modelRegion: true,
    area: 4_000,
    width: 140,
    height: 32
  });
  const pureModeChip = scoreModelTriggerCandidate({
    label: 'Extended Pro',
    targetIntent: 'gpt-5.4-pro',
    projectModelMode: true,
    modelRegion: true,
    area: 5_440,
    width: 160,
    height: 34
  });
  const genericHeader = scoreModelTriggerCandidate({
    label: 'ChatGPT model-switcher-dropdown-button',
    targetIntent: 'gpt-5.4-pro',
    highConfidence: true,
    modelRegion: true,
    hasDataTestId: true,
    area: 4_000,
    width: 130,
    height: 32
  });

  assert.equal(exactTarget > genericHeader, true);
  assert.equal(pureModeChip, -1);
  assert.equal(
    scoreModelTriggerCandidate({
      label: 'Extended Pro, click to remove',
      targetIntent: 'gpt-5.4-pro',
      projectModelMode: true,
      modelRegion: true,
      area: 5_440,
      width: 160,
      height: 34
    }),
    -1
  );
});

test('chatgpt-ui-primitives: does not score off-region project mode or stale-open project option triggers', () => {
  assert.equal(
    scoreModelTriggerCandidate({
      label: 'Extended Pro',
      targetIntent: 'gpt-5.4-pro',
      projectModelMode: true,
      modelRegion: false,
      area: 5_440,
      width: 160,
      height: 34
    }),
    -1
  );
  assert.equal(
    scoreModelTriggerCandidate({
      label: 'Open project options',
      targetIntent: 'gpt-5.4-pro',
      projectOptions: true,
      modelRegion: true,
      menuOpen: true,
      area: 1_024,
      width: 32,
      height: 32
    }),
    -1
  );
  assert.equal(
    scoreModelTriggerCandidate({
      label: 'Open project options for Agentify',
      targetIntent: 'gpt-5.5-pro',
      projectOptions: true,
      modelRegion: true,
      menuOpen: false,
      area: 1_024,
      width: 32,
      height: 32
    }),
    -1
  );
});

test('chatgpt-ui-primitives: scores target model options and pending trigger tracking', () => {
  assert.equal(
    scoreModelOptionCandidate({
      label: 'GPT-5.4 Pro legacy',
      targetIntent: 'gpt-5.4-pro',
      optionInsideMenu: true,
      area: 7_200,
      width: 200,
      height: 36
    }),
    280
  );
  assert.equal(
    scoreModelOptionCandidate({
      label: 'GPT-5.5 Pro',
      targetIntent: 'gpt-5.4-pro',
      optionInsideMenu: true,
      area: 7_200,
      width: 200,
      height: 36
    }),
    -1
  );
  assert.equal(
    scoreModelOptionCandidate({
      label: 'Try again • 5.5 Pro',
      targetIntent: 'gpt-5.5-pro',
      optionInsideMenu: true,
      area: 7_200,
      width: 200,
      height: 36
    }),
    -1
  );
  assert.equal(
    shouldTrackPendingModelTrigger({ action: 'pointer_trigger', signature: 'x', menuOpen: false }),
    true
  );
  assert.equal(
    shouldTrackPendingModelTrigger({ action: 'pointer_trigger', signature: 'x', menuOpen: true }),
    false
  );
});

test('chatgpt-ui-primitives: scores Configure and Legacy model controls in picker menus', () => {
  assert.equal(
    scoreModelConfigureCandidate({
      label: 'Configure...',
      optionInsideMenu: true,
      isButtonLike: true,
      area: 7_200,
      width: 200,
      height: 36
    }),
    200
  );
  assert.equal(
    scoreModelConfigureCandidate({
      label: 'Configure...',
      optionInsideMenu: false,
      isButtonLike: true,
      area: 7_200,
      width: 200,
      height: 36
    }),
    -1
  );
  assert.equal(
    scoreModelConfigureCandidate({
      label: 'model-configure-modal Configure...',
      optionInsideMenu: false,
      highConfidenceConfigure: true,
      isButtonLike: true,
      area: 7_200,
      width: 200,
      height: 36
    }),
    260
  );
  assert.equal(
    scoreModelConfigureCandidate({
      label: 'Configure...',
      optionInsideMenu: true,
      highConfidenceConfigure: true,
      isButtonLike: false,
      area: 7_200,
      width: 200,
      height: 36
    }),
    340
  );
  assert.equal(
    scoreModelConfigureCandidate({
      label: 'Latest Instant Thinking Pro Configure...',
      optionInsideMenu: true,
      isButtonLike: false,
      area: 70_000,
      width: 400,
      height: 180
    }),
    -1
  );
  assert.equal(
    scoreModelLegacyModelsCandidate({
      label: 'Legacy models',
      optionInsideMenu: true,
      isButtonLike: true,
      ariaExpanded: 'false',
      area: 7_200,
      width: 200,
      height: 36
    }),
    210
  );
  assert.equal(
    scoreModelLegacyModelsCandidate({
      label: 'Legacy models',
      optionInsideMenu: true,
      isButtonLike: true,
      ariaExpanded: 'true',
      area: 7_200,
      width: 200,
      height: 36
    }),
    -1
  );
});

test('chatgpt-ui-primitives: scores nested model version dropdown controls', () => {
  assert.equal(
    scoreModelVersionDropdownCandidate({
      label: 'Latest',
      optionInsideMenu: true,
      isButtonLike: true,
      ariaExpanded: 'false',
      area: 6_000,
      width: 120,
      height: 36
    }),
    300
  );
  assert.equal(
    scoreModelVersionDropdownCandidate({
      label: 'Model Latest',
      optionInsideMenu: true,
      isButtonLike: true,
      ariaExpanded: 'false',
      area: 34_000,
      width: 360,
      height: 80
    }),
    220
  );
  assert.equal(
    scoreModelVersionDropdownCandidate({
      label: 'Latest',
      optionInsideMenu: true,
      isButtonLike: true,
      ariaExpanded: 'true',
      area: 6_000,
      width: 120,
      height: 36
    }),
    -1
  );
  assert.equal(
    scoreModelVersionDropdownCandidate({
      label: 'Latest Instant 5.3 Thinking 5.5 Pro 5.5 Configure...',
      optionInsideMenu: true,
      isButtonLike: false,
      ariaExpanded: 'false',
      area: 250_000,
      width: 800,
      height: 300
    }),
    -1
  );
});

test('chatgpt-ui-primitives: exposes browser evaluator source for the controller', () => {
  assert.match(CHATGPT_MODEL_PICKER_PRIMITIVES_JS, /modelPickerPrimitives/);
  assert.match(CHATGPT_MODEL_PICKER_PRIMITIVES_JS, /scoreModelTriggerCandidate/);
  assert.match(CHATGPT_MODEL_PICKER_PRIMITIVES_JS, /scoreModelConfigureCandidate/);
  assert.match(CHATGPT_MODEL_PICKER_PRIMITIVES_JS, /scoreModelLegacyModelsCandidate/);
  assert.match(CHATGPT_MODEL_PICKER_PRIMITIVES_JS, /scoreModelVersionDropdownCandidate/);
  assert.match(CHATGPT_MODEL_PICKER_PRIMITIVES_JS, /isModeOnlyModelPickerState/);
  assert.match(CHATGPT_MODEL_PICKER_PRIMITIVES_JS, /isModelGenerationPickerState/);
  assert.match(CHATGPT_MODEL_PICKER_PRIMITIVES_JS, /isProjectModelModeControlDescriptor/);
  assert.match(CHATGPT_MODEL_PICKER_PRIMITIVES_JS, /modelOptionLabelLooksSelected/);
});

test('chatgpt-ui-primitives: maps usable mode labels and rejects attachment chrome', () => {
  assert.equal(modeIntentForLabel('Extended Pro'), 'extended-pro');
  assert.equal(modeIntentForLabel('Pro'), 'extended-pro');
  assert.equal(modeIntentForLabel('Pro Extended'), 'extended-pro');
  assert.equal(modeIntentForLabel('Pro Standard'), null);
  assert.equal(modeIntentForLabel('Thinking'), 'thinking');
  assert.equal(modeIntentForLabel('Reasoning'), 'thinking');
  assert.equal(modeIntentForLabel('Medium'), 'thinking');
  assert.equal(modeIntentForLabel('Fast'), 'instant');
  assert.equal(modeIntentForLabel('uploaded Thinking attached file'), null);
  assert.equal(modeIntentLabelLooksUsable('uploaded Thinking attached file', 'thinking'), false);
  assert.equal(modeIntentLabelLooksUsable('Medium', 'thinking'), true);
  assert.equal(modeIntentLabelLooksUsable('Pro Extended', 'extended-pro'), true);
  assert.equal(modeIntentLabelLooksUsable('Pro Standard', 'extended-pro'), false);
});

test('chatgpt-ui-primitives: reads the composer mode pill through its remaining-run count badge', () => {
  // The composer mode pill renders the remaining Pro runs as a separate span, so
  // its concatenated text is "6Pro" and the bare-Pro anchor no longer starts the
  // string. Observed on chatgpt.com project pages, 2026-09-05.
  assert.equal(modeIntentForLabel('6Pro'), 'extended-pro');
  assert.equal(modeIntentForLabel('6 Pro'), 'extended-pro');
  assert.equal(modeIntentLabelLooksUsable('6Pro', 'extended-pro'), true);
  assert.equal(modeIntentLabelLooksUsable('12 Pro', 'extended-pro'), true);
  // The count badge must not turn unrelated chrome into a mode label.
  assert.equal(modeIntentForLabel('provi Pro, open profile menu accounts-profile-button proviPro'), null);
  assert.equal(modeIntentForLabel('6 Pro Standard'), null);
  assert.equal(modeIntentForLabel('Upgrade to Pro'), null);
  assert.equal(modeIntentForLabel('5.5 Pro'), null);
});

test('chatgpt-ui-primitives: scores the counted composer mode pill as an activated trigger', () => {
  const pill = {
    label: '6Pro',
    targetIntent: 'extended-pro',
    active: false,
    highConfidence: false,
    modeRegion: true,
    inComposer: true,
    promptProximityBoost: 120,
    hasDataTestId: false,
    area: 82 * 36,
    width: 82,
    height: 36,
    y: 184
  };
  assert.ok(scoreModeTriggerCandidate(pill) > 0);
  assert.equal(modeTriggerConfirmsActive({ ...pill, menuOpen: false }), true);
});

test('chatgpt-ui-primitives: recognizes a menu option the surface itself marks selected', () => {
  assert.equal(modeOptionLooksSelected({ ariaChecked: 'true' }), true);
  assert.equal(modeOptionLooksSelected({ ariaSelected: 'true' }), true);
  assert.equal(modeOptionLooksSelected({ ariaPressed: 'true' }), true);
  assert.equal(modeOptionLooksSelected({ ariaCurrent: 'true' }), true);
  assert.equal(modeOptionLooksSelected({ ariaCurrent: 'page' }), true);
  assert.equal(modeOptionLooksSelected({ dataState: 'checked' }), true);
  assert.equal(modeOptionLooksSelected({ dataState: 'active' }), true);
  assert.equal(modeOptionLooksSelected({ dataState: 'on' }), true);
  assert.equal(modeOptionLooksSelected({ ariaChecked: 'false', dataState: 'unchecked' }), false);
  assert.equal(modeOptionLooksSelected({ ariaCurrent: 'false' }), false);
  assert.equal(modeOptionLooksSelected({ dataState: 'highlighted' }), false);
  assert.equal(modeOptionLooksSelected({}), false);
  assert.equal(modeOptionLooksSelected(), false);
});

test('chatgpt-ui-primitives: reads a zero-based power scale of any size with three distinct levels', () => {
  assert.equal(modePowerScaleLooksSupported({ min: 0, max: 4, current: 0 }), true);
  assert.equal(modePowerScaleLooksSupported({ min: 0, max: 4, current: 4 }), true);
  assert.equal(modePowerScaleLooksSupported({ min: 0, max: 5, current: 4 }), true);
  assert.equal(modePowerScaleLooksSupported({ min: 0, max: 1, current: 1 }), false);
  assert.equal(modePowerScaleLooksSupported({ min: 1, max: 5, current: 1 }), false);
  assert.equal(modePowerScaleLooksSupported({ min: 0, max: 4, current: 5 }), false);
});

// Minimal element stand-ins: the track lookup only walks parents, matches the
// data-orientation selector and asks containment.
function fakeElement(name, { parent = null, horizontal = false } = {}) {
  const element = {
    name,
    horizontal,
    parentElement: parent,
    closest(selector) {
      for (let node = this; node; node = node.parentElement) {
        if (selector === '[data-orientation="horizontal"]' && node.horizontal) return node;
      }
      return null;
    },
    contains(other) {
      for (let node = other; node; node = node.parentElement) if (node === this) return true;
      return false;
    }
  };
  return element;
}

test('chatgpt-ui-primitives: the power track is the row around the thumb, never the thumb itself', () => {
  // Live 2026-12-13: the thumb carries data-orientation="horizontal" itself
  // and sits inside the Power row, which spans the rail.
  const menu = fakeElement('menu');
  const powerRow = fakeElement('power-row', { parent: menu });
  const rail = fakeElement('rail', { parent: powerRow });
  const thumb = fakeElement('thumb', { parent: rail, horizontal: true });
  assert.equal(modePowerTrack(thumb, powerRow), powerRow);

  // Without a Power row around it, the nearest horizontal ancestor above the
  // thumb, else its parent.
  const root = fakeElement('slider-root', { horizontal: true });
  const wrapper = fakeElement('wrapper', { parent: root });
  const looseThumb = fakeElement('loose-thumb', { parent: wrapper, horizontal: true });
  assert.equal(modePowerTrack(looseThumb, null), root);
  assert.equal(modePowerTrack(looseThumb, fakeElement('other-row')), root);
  const bareThumb = fakeElement('bare-thumb', { parent: fakeElement('bare-parent'), horizontal: true });
  assert.equal(modePowerTrack(bareThumb, null).name, 'bare-parent');
});

test('chatgpt-ui-primitives: rejects missing and malformed power attributes before numeric conversion', () => {
  assert.equal(parseModePowerInteger('0'), 0);
  assert.equal(parseModePowerInteger(' 4 '), 4);
  for (const value of [null, undefined, '', ' ', '4.0', '1e0', 'NaN', false, 0]) {
    assert.equal(parseModePowerInteger(value), null, String(value));
  }
});

test('chatgpt-ui-primitives: aims Pro at the top level, Medium second and Instant lowest on any scale', () => {
  for (const max of [4, 5]) {
    assert.equal(modePowerTargetIndex({ intent: 'extended-pro', max }), max);
    assert.equal(modePowerTargetIndex({ intent: 'thinking', max }), 1);
    assert.equal(modePowerTargetIndex({ intent: 'instant', max }), 0);
  }
  assert.equal(modePowerTargetIndex({ intent: 'something-else', max: 5 }), null);
});

test('chatgpt-ui-primitives: reads the level name, place and count from the slider status line', () => {
  assert.deepEqual(modePowerLevelFromStatus('Pro, 6 of 6. Consumes usage faster'), { label: 'Pro', position: 6, count: 6 });
  assert.deepEqual(modePowerLevelFromStatus('Extra High, 4 of 5.'), { label: 'Extra High', position: 4, count: 5 });
  assert.equal(modePowerLevelFromStatus('Use Left and Right arrow keys to adjust power'), null);
  assert.equal(modePowerLevelFromStatus(null), null);
});

test('chatgpt-ui-primitives: the header switch between ChatGPT and Codex is never a mode control', () => {
  const label = 'switch mode, current mode: chatgpt chatgptchatgpt';
  assert.equal(scoreModeTriggerCandidate({ label, targetIntent: 'extended-pro', modeRegion: true, width: 112, height: 32, area: 3584, y: 10 }), -1);
});

test('chatgpt-ui-primitives: classifies high-confidence mode controls', () => {
  assert.equal(
    isHighConfidenceModeControlDescriptor({
      label: 'ChatGPT',
      dataTestId: 'model-switcher-dropdown-button'
    }),
    true
  );
  assert.equal(
    isHighConfidenceModeControlDescriptor({
      label: 'Choose mode',
      aria: 'Mode selector'
    }),
    true
  );
  assert.equal(isHighConfidenceModeControlDescriptor({ label: 'Reason about this' }), false);
});

test('chatgpt-ui-primitives: scores mode triggers with composer and prompt boosts', () => {
  const targetInComposer = scoreModeTriggerCandidate({
    label: 'Extended Pro',
    intent: 'extended-pro',
    targetIntent: 'extended-pro',
    modeRegion: true,
    inComposer: true,
    promptProximityBoost: 160,
    area: 4_000,
    width: 140,
    height: 32,
    y: 880
  });
  const genericHeader = scoreModeTriggerCandidate({
    label: 'ChatGPT model-switcher-dropdown-button',
    targetIntent: 'extended-pro',
    highConfidence: true,
    modeRegion: true,
    hasDataTestId: true,
    area: 4_000,
    width: 140,
    height: 32,
    y: 40
  });
  const activeNonTarget = scoreModeTriggerCandidate({
    label: 'Thinking',
    intent: 'thinking',
    targetIntent: 'extended-pro',
    active: true,
    modeRegion: true,
    area: 4_000,
    width: 140,
    height: 32,
    y: 880
  });
  const currentMedium = scoreModeTriggerCandidate({
    label: 'Medium',
    targetIntent: 'thinking',
    modeRegion: true,
    inComposer: true,
    promptProximityBoost: 160,
    area: 4_000,
    width: 140,
    height: 32,
    y: 880
  });
  const currentHigh = scoreModeTriggerCandidate({
    label: 'High',
    targetIntent: 'extended-pro',
    modeRegion: true,
    inComposer: true,
    promptProximityBoost: 160,
    area: 2_400,
    width: 75,
    height: 32,
    y: 880
  });
  const unrelatedHigh = scoreModeTriggerCandidate({
    label: 'High',
    targetIntent: 'extended-pro',
    modeRegion: false,
    inComposer: false,
    area: 2_400,
    width: 75,
    height: 32,
    y: 240
  });

  assert.equal(targetInComposer > genericHeader, true);
  assert.equal(genericHeader > activeNonTarget, true);
  assert.equal(currentMedium > 0, true);
  assert.equal(currentHigh > 0, true);
  assert.equal(unrelatedHigh, -1);
});

test('chatgpt-ui-primitives: visible composer mode chip can confirm active mode', () => {
  assert.equal(
    modeTriggerConfirmsActive({
      label: 'Extended Pro',
      intent: 'extended-pro',
      targetIntent: 'extended-pro',
      modeRegion: true,
      inComposer: true,
      promptProximityBoost: 160,
      menuOpen: false
    }),
    true
  );
  assert.equal(
    modeTriggerConfirmsActive({
      label: 'Extended Pro',
      intent: 'extended-pro',
      targetIntent: 'extended-pro',
      modeRegion: true,
      inComposer: true,
      promptProximityBoost: 160,
      menuOpen: true
    }),
    false
  );
  assert.equal(
    modeTriggerConfirmsActive({
      label: 'Extended Pro, click to remove',
      targetIntent: 'extended-pro',
      modeRegion: true,
      inComposer: true,
      promptProximityBoost: 160,
      menuOpen: false
    }),
    false
  );
});

test('chatgpt-ui-primitives: rejects off-region mode triggers and scores mode options', () => {
  assert.equal(
    scoreModeTriggerCandidate({
      label: 'Thinking',
      intent: 'thinking',
      targetIntent: 'thinking',
      modeRegion: false,
      highConfidence: false,
      area: 4_000,
      width: 140,
      height: 32,
      y: 880
    }),
    -1
  );
  assert.equal(
    scoreModeTriggerCandidate({
      label: 'Open project icon and color menu. Selected icon: folder. Selected icon color: default color, black in light mode, white in dark mode. project-modal-trigger',
      targetIntent: 'instant',
      modeRegion: true,
      area: 4_000,
      width: 140,
      height: 32,
      y: 880
    }),
    -1
  );
  assert.equal(
    scoreModeTriggerCandidate({
      label: 'Open conversation options for nonce mode-switch test',
      targetIntent: 'extended-pro',
      modeRegion: true,
      area: 4_000,
      width: 140,
      height: 32,
      y: 880
    }),
    -1
  );
  assert.equal(
    scoreModeOptionCandidate({
      label: 'Extended Pro',
      targetIntent: 'extended-pro',
      optionInsideMenu: true,
      area: 7_200,
      width: 200,
      height: 36
    }),
    260
  );
  assert.equal(
    scoreModeOptionCandidate({
      label: 'Pro Extended',
      targetIntent: 'extended-pro',
      optionInsideMenu: true,
      area: 7_200,
      width: 200,
      height: 36
    }),
    260
  );
  assert.equal(
    scoreModeOptionCandidate({
      label: 'Pro Standard',
      targetIntent: 'extended-pro',
      optionInsideMenu: true,
      area: 7_200,
      width: 200,
      height: 36
    }),
    -1
  );
  assert.equal(
    scoreModeOptionCandidate({
      label: 'Thinking',
      targetIntent: 'extended-pro',
      optionInsideMenu: true,
      area: 7_200,
      width: 200,
      height: 36
    }),
    -1
  );
});

test('chatgpt-ui-primitives: exposes mode browser evaluator source and pending trigger behavior', () => {
  assert.equal(
    shouldTrackPendingModeTrigger({ action: 'pointer_trigger', signature: 'x', menuOpen: true }),
    true
  );
  assert.equal(shouldTrackPendingModeTrigger({ action: 'pointer_option', signature: 'x' }), false);
  assert.match(CHATGPT_MODE_PICKER_PRIMITIVES_JS, /modePickerPrimitives/);
  assert.match(CHATGPT_MODE_PICKER_PRIMITIVES_JS, /scoreModeTriggerCandidate/);
  assert.match(CHATGPT_MODE_PICKER_PRIMITIVES_JS, /modeTriggerConfirmsActive/);
  assert.match(CHATGPT_MODE_PICKER_PRIMITIVES_JS, /modePowerScaleLooksSupported/);
  assert.match(CHATGPT_MODE_PICKER_PRIMITIVES_JS, /modeOptionLooksSelected/);
  assert.match(CHATGPT_MODE_PICKER_PRIMITIVES_JS, /isHighConfidenceModeControlDescriptor/);
});

test('mode primitives: the control name "thinking effort" is not the Thinking mode', () => {
  // Live 2026-09-26: the trigger read "Select ChatGPT model thinking effort" + "Pro"
  // while the slider sat at Pro, and an image request meant for Thinking was sent in Pro.
  const label = 'Select ChatGPT model thinking effortPro';
  assert.notEqual(modeIntentForLabel(label), 'thinking');
  assert.equal(modeTriggerConfirmsActive({
    label,
    targetIntent: 'thinking',
    active: false,
    modeRegion: true,
    inComposer: true,
    menuOpen: false
  }), false);
  assert.equal(modeIntentForLabel('Thinking'), 'thinking');
  assert.equal(modeIntentForLabel('Medium'), 'thinking');
});

test('mode primitives: reads 6.3 Astra Pro closed trigger and rejects Fast speed checkbox', () => {
  // Observed live on ChatGPT web 2026-12-16: closed trigger button reads
  // aria-label "Select ChatGPT model" + text "6.3 Astra Pro", and the open
  // 6.3 Astra menu contains a Fast ("Increased usage") speed checkbox.
  assert.equal(modeIntentForLabel('Select ChatGPT model 6.3 Astra Pro'), 'extended-pro');
  assert.equal(modeIntentForLabel('6.3 Astra Pro'), 'extended-pro');
  assert.equal(modeIntentLabelLooksUsable('Select ChatGPT model 6.3 Astra Pro', 'extended-pro'), true);
  assert.equal(modeIntentForLabel('Select ChatGPT model 6.2 Sol Medium'), 'thinking');
  assert.equal(modeIntentForLabel('Select ChatGPT model Instant'), 'instant');
  assert.equal(modeIntentForLabel('Select ChatGPT model 6.3 Astra Light'), null);
  assert.equal(modeIntentForLabel('Fast Increased usage'), null);
  assert.equal(modeIntentLabelLooksUsable('Fast Increased usage', 'instant'), false);
  assert.equal(modeIntentForLabel('Pro consumes usage faster'), null);
  assert.equal(
    isHighConfidenceModeControlDescriptor({
      label: 'Select ChatGPT model 6.3 Astra Pro',
      aria: 'Select ChatGPT model',
      composerNavigationTarget: 'reasoning'
    }),
    true
  );
  assert.equal(
    modeTriggerConfirmsActive({
      label: 'Select ChatGPT model 6.3 Astra Pro',
      targetIntent: 'extended-pro',
      active: false,
      highConfidence: true,
      modeRegion: true,
      inComposer: true,
      menuOpen: false
    }),
    true
  );
  assert.ok(
    scoreModeTriggerCandidate({
      label: 'Light',
      targetIntent: 'extended-pro',
      modeRegion: true,
      inComposer: true,
      promptProximityBoost: 140,
      area: 2_400,
      width: 75,
      height: 32,
      y: 700
    }) > 0
  );
});
